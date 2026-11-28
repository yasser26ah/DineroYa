// ============================================================================
// DineroYa — Núcleo del servidor (estado en D1 + reglas de permisos)
// ============================================================================
import type { FreebuffUser } from '@freebuff/auth';
import { LocalDataAdapter, createMemoryStorage, setStorageBackend } from '../services/localAdapter';
import type { Profile } from '../types';
import type { AuthUser } from '../services/inputs';

// --- Tipos mínimos de D1 (sin dependencias extra) ---------------------------
export interface D1Result { success: boolean; meta?: { changes?: number } }
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = unknown>(): Promise<T | null>;
  all<T = unknown>(): Promise<{ results?: T[] }>;
  run(): Promise<D1Result>;
}
export interface D1Database { prepare(query: string): D1PreparedStatement }

export interface Env {
  DB: D1Database;
  ASSETS: { fetch(request: Request): Promise<Response> };
  FREEBUFF_CLIENT_ID: string;
  FREEBUFF_ISSUER?: string;
  APP_ORIGIN: string;
}

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : 'Error inesperado');

// --- Estado en D1 -----------------------------------------------------------
interface StateRow { data: string; rev: number }
let schemaReady = false;

export async function ensureSchema(env: Env): Promise<void> {
  if (schemaReady) return;
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS app_state (id TEXT PRIMARY KEY, data TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)',
  ).run();
  await env.DB.prepare(
    "INSERT OR IGNORE INTO app_state (id, data, rev, updated_at) VALUES ('main', '{}', 0, ?)",
  ).bind(new Date().toISOString()).run();
  // Copias del estado anterior a cada cambio: la red de seguridad si algo se
  // corrompe o alguien importa/restaura el respaldo equivocado.
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS app_state_backups (id INTEGER PRIMARY KEY AUTOINCREMENT, rev INTEGER NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL, data TEXT NOT NULL, created_at TEXT NOT NULL)',
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_backups_created ON app_state_backups(created_at DESC)',
  ).run();
  // Errores del Worker: sin esto, un fallo en producción no deja rastro.
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS app_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, op TEXT NOT NULL, message TEXT NOT NULL, stack TEXT, user_id TEXT, path TEXT, created_at TEXT NOT NULL)',
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_errors_created ON app_errors(created_at DESC)',
  ).run();
  schemaReady = true;
}

// --- Diagnóstico -------------------------------------------------------------
export interface ServerErrorInfo {
  id: number;
  op: string;
  message: string;
  stack?: string | null;
  userId?: string | null;
  path?: string | null;
  createdAt: string;
}

const MAX_ERRORS = 100;

/** Registra un fallo del Worker. Best-effort: nunca rompe la respuesta. */
export async function recordError(
  env: Env,
  info: { op: string; message: string; stack?: string; userId?: string | null; path?: string | null },
): Promise<void> {
  try {
    await ensureSchema(env);
    await env.DB.prepare(
      'INSERT INTO app_errors (op, message, stack, user_id, path, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(
      (info.op || 'desconocida').slice(0, 80),
      info.message.slice(0, 500),
      (info.stack ?? '').slice(0, 4000),
      info.userId ?? null,
      info.path ?? null,
      new Date().toISOString(),
    ).run();
    await env.DB.prepare(
      'DELETE FROM app_errors WHERE id NOT IN (SELECT id FROM app_errors ORDER BY id DESC LIMIT ?)',
    ).bind(MAX_ERRORS).run();
  } catch {
    // Si el diagnóstico falla, el error original sigue su curso.
  }
}

export async function listServerErrors(env: Env): Promise<ServerErrorInfo[]> {
  await ensureSchema(env);
  const res = await env.DB.prepare(
    'SELECT id, op, message, stack, user_id, path, created_at FROM app_errors ORDER BY id DESC LIMIT 50',
  ).all<{ id: number; op: string; message: string; stack: string | null; user_id: string | null; path: string | null; created_at: string }>();
  return (res.results ?? []).map(r => ({
    id: r.id, op: r.op, message: r.message, stack: r.stack,
    userId: r.user_id, path: r.path, createdAt: r.created_at,
  }));
}

// --- Respaldos automáticos ---------------------------------------------------
export interface BackupInfo {
  id: number;
  rev: number;
  kind: string;
  size: number;
  createdAt: string;
}

/** Copias conservadas; al superar este número se descarta la más antigua. */
export const BACKUP_KEEP = 40;
/** Frecuencia mínima de una copia automática. */
const AUTO_BACKUP_MS = 6 * 60 * 60 * 1000;

/**
 * Guarda el estado anterior a un cambio. Es best-effort a propósito: si el
 * respaldo falla, la escritura principal ya quedó hecha y no se revierte.
 */
export async function snapshotState(env: Env, data: string, rev: number, kind: string): Promise<void> {
  try {
    if (kind === 'auto') {
      const last = await env.DB.prepare(
        'SELECT created_at FROM app_state_backups ORDER BY id DESC LIMIT 1',
      ).first<{ created_at: string }>();
      if (last && Date.now() - Date.parse(last.created_at) < AUTO_BACKUP_MS) return;
    }
    await env.DB.prepare(
      'INSERT INTO app_state_backups (rev, kind, size, data, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(rev, kind, data.length, data, new Date().toISOString()).run();
    await env.DB.prepare(
      'DELETE FROM app_state_backups WHERE id NOT IN (SELECT id FROM app_state_backups ORDER BY id DESC LIMIT ?)',
    ).bind(BACKUP_KEEP).run();
  } catch {
    // Silencioso a propósito: nunca debe tumbar la operación del usuario.
  }
}

/** Medidas del estado guardado: sirven para decidir cuándo dejar el blob. */
export interface StateHealth {
  rev: number;
  bytes: number;
  updatedAt: string | null;
  backups: number;
  errors: number;
}

export async function stateHealth(env: Env): Promise<StateHealth> {
  await ensureSchema(env);
  const main = await env.DB.prepare(
    'SELECT rev, length(data) AS bytes, updated_at FROM app_state WHERE id = ?',
  ).bind('main').first<{ rev: number; bytes: number; updated_at: string }>();
  const backups = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM app_state_backups',
  ).first<{ n: number }>();
  const errors = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM app_errors',
  ).first<{ n: number }>();
  return {
    rev: main?.rev ?? 0,
    bytes: main?.bytes ?? 0,
    updatedAt: main?.updated_at ?? null,
    backups: backups?.n ?? 0,
    errors: errors?.n ?? 0,
  };
}

export async function listBackups(env: Env): Promise<BackupInfo[]> {
  await ensureSchema(env);
  const res = await env.DB.prepare(
    'SELECT id, rev, kind, size, created_at FROM app_state_backups ORDER BY id DESC LIMIT ?',
  ).bind(BACKUP_KEEP).all<{ id: number; rev: number; kind: string; size: number; created_at: string }>();
  return (res.results ?? []).map(r => ({
    id: r.id, rev: r.rev, kind: r.kind, size: r.size, createdAt: r.created_at,
  }));
}

/** Vuelve el estado completo a una copia. Antes guarda el estado actual. */
export async function restoreBackup(env: Env, id: number): Promise<Record<string, string>> {
  await ensureSchema(env);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Respaldo inválido');
  const row = await env.DB.prepare(
    'SELECT data FROM app_state_backups WHERE id = ?',
  ).bind(id).first<{ data: string }>();
  if (!row) throw new HttpError(404, 'Respaldo no encontrado');

  let restored: Record<string, string>;
  try {
    const parsed = JSON.parse(row.data);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('formato');
    restored = parsed as Record<string, string>;
  } catch {
    throw new HttpError(400, 'El respaldo está dañado y no se puede restaurar');
  }

  for (let attempt = 0; attempt < 4; attempt++) {
    const { keys, rev } = await readState(env);
    if (await writeState(env, rev, restored)) {
      await snapshotState(env, JSON.stringify(keys), rev, 'pre-restore');
      return restored;
    }
  }
  throw new HttpError(409, 'Otra operación guardó al mismo tiempo. Vuelve a intentarlo.');
}

export async function readState(env: Env): Promise<{ keys: Record<string, string>; rev: number }> {
  await ensureSchema(env);
  const row = await env.DB.prepare('SELECT data, rev FROM app_state WHERE id = ?').bind('main').first<StateRow>();
  let keys: Record<string, string> = {};
  if (row?.data) {
    try { keys = JSON.parse(row.data) as Record<string, string>; } catch { keys = {}; }
  }
  // Resto del módulo de Caja retirado: desaparece del estado al siguiente guardado.
  delete keys.db_cash_sessions;
  return { keys, rev: row?.rev ?? 0 };
}

export async function writeState(env: Env, rev: number, keys: Record<string, string>): Promise<boolean> {
  const res = await env.DB.prepare(
    'UPDATE app_state SET data = ?, rev = rev + 1, updated_at = ? WHERE id = ? AND rev = ?',
  ).bind(JSON.stringify(keys), new Date().toISOString(), 'main', rev).run();
  return (res.meta?.changes ?? 0) > 0;
}

export function toClient(keys: Record<string, string>) {
  const get = <T,>(key: string, fallback: T): T => {
    const raw = keys[key];
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  return {
    profiles: get<Profile[]>('db_profiles', []),
    roles: get('db_roles', []),
    clients: get('db_clients', []),
    loans: get('db_loans', []),
    installments: get('db_installments', []),
    payments: get('db_payments', []),
    activities: get('db_activities', []),
    auditEvents: get('db_audit', []),
    applications: get('db_applications', []),
    paymentMethods: get('db_payment_methods', []),
    notificationTemplates: get('db_notification_templates', []),
    notifications: get('db_notifications', []),
    paymentChannels: get('db_payment_channels', []),
    settings: get('db_settings', null),
  };
}

export const toAuthUser = (profile: Profile): AuthUser => ({
  id: profile.id,
  email: profile.email ?? '',
  fullName: profile.fullName,
  role: profile.role,
  clientId: profile.clientId ?? null,
});

/** Carga estado, ejecuta la operación con la misma lógica del adaptador y guarda. */
export async function withState<T>(
  env: Env,
  user: FreebuffUser,
  fn: (adapter: LocalDataAdapter, profile: Profile) => T | Promise<T>,
  opts: { op?: string } = {},
): Promise<{ result: T; profile: Profile; keys: Record<string, string> }> {
  const name = (user.name ?? '').trim() || (user.email ?? '').split('@')[0] || 'Usuario';
  for (let attempt = 0; attempt < 4; attempt++) {
    const { keys, rev } = await readState(env);
    const store = createMemoryStorage(keys);
    const before = JSON.stringify(keys);
    setStorageBackend(store);
    let result: T;
    let profile: Profile;
    try {
      const adapter = new LocalDataAdapter({
        seedDemo: false,
        actor: { id: user.sub, email: user.email ?? '', fullName: name, role: 'cliente' },
      });
      profile = adapter.upsertProfile({ id: user.sub, fullName: name, email: user.email });
      if (!profile.active) throw new HttpError(403, 'Tu cuenta está desactivada. Pide al administrador que la reactive.');
      result = await fn(adapter, profile);
    } catch (e) {
      // Aun si la acción falla o no está permitida, el alta del perfil debe quedar guardada.
      const pending = store.dump();
      if (JSON.stringify(pending) !== before) await writeState(env, rev, pending).catch(() => false);
      throw e;
    } finally {
      setStorageBackend(null);
    }
    const next = store.dump();
    if (JSON.stringify(next) === before) return { result, profile, keys: next };
    if (await writeState(env, rev, next)) {
      // Se respalda el estado PREVIO: es el punto al que se querría volver.
      await snapshotState(env, before, rev, opts.op === 'importBackup' ? 'before-import' : 'auto');
      return { result, profile, keys: next };
    }
  }
  throw new HttpError(409, 'Otra operación guardó al mismo tiempo. Vuelve a intentarlo.');
}

// --- Operaciones permitidas -------------------------------------------------
type Args = any;
export const OPS: Record<string, (a: LocalDataAdapter, x: Args) => unknown> = {
  createClient: (a, x) => a.createClient(x),
  updateClient: (a, x) => a.updateClient(x.id, x.patch),
  mergeClients: (a, x) => a.mergeClients(x.keepId, x.mergeId),
  createLoan: (a, x) => a.createLoan(x),
  restructureLoan: (a, x) => a.restructureLoan(x),
  cancelLoan: (a, x) => a.cancelLoan(x.id, x.reason),
  assignLoan: (a, x) => a.assignLoan(x.id, x.userId),
  registerPayment: (a, x) => a.registerPayment(x),
  voidPayment: (a, x) => a.voidPayment(x.id, x.reason),
  logActivity: (a, x) => a.logActivity(x),
  updateSettings: (a, x) => a.updateSettings(x),
  updateProfileRole: (a, x) => a.updateProfileRole(x.userId, x.role),
  toggleProfileActive: (a, x) => a.toggleProfileActive(x.userId, x.active),
  savePaymentMethod: (a, x) => a.savePaymentMethod(x),
  saveRole: (a, x) => a.saveRole(x),
  deleteRole: (a, x) => a.deleteRole(x.id),
  saveNotificationTemplate: (a, x) => a.saveNotificationTemplate(x),
  createNotification: (a, x) => a.createNotification(x),
  setNotificationStatus: (a, x) => a.setNotificationStatus(x.id, x.status),
  savePaymentChannel: (a, x) => a.savePaymentChannel(x),
  createApplication: (a, x) => a.createApplication(x),
  updateApplicationStatus: (a, x) => a.updateApplicationStatus(x.id, x.status, x.reviewNotes, x.approvedAmount),
  linkClientToProfile: (a, x) => a.linkClientToProfile(x.userId, x.clientId),
  saveOwnProfile: (a, x) => a.saveOwnProfile(x),
  importBackup: (a, x) => a.importBackup(x),
};

export const ADMIN_ONLY = new Set([
  'updateProfileRole', 'toggleProfileActive', 'saveRole', 'deleteRole', 'importBackup', 'mergeClients',
]);
/** El rol cliente solo registra sus propias solicitudes y completa su ficha. */
export const CLIENT_ONLY = new Set(['createApplication', 'saveOwnProfile']);

/** Ejecuta una operación autenticada aplicando las reglas de permisos. */
export async function runOperation(env: Env, user: FreebuffUser, name: string, args: unknown) {
  const run = OPS[name];
  if (!run) throw new HttpError(404, 'Operación no soportada');
  return withState(env, user, (adapter, profile) => {
    if (profile.role === 'cliente') {
      if (!CLIENT_ONLY.has(name)) throw new HttpError(403, 'Tu cuenta no tiene permiso para esta acción');
      // El perfil y la ficha salen del usuario autenticado: el formulario no
      // puede apuntar a otra ficha ni a otro usuario.
      return run(adapter, {
        ...(args as object),
        clientId: profile.clientId ?? null,
        profileId: profile.id,
      });
    }
    if (ADMIN_ONLY.has(name) && profile.role !== 'admin') {
      throw new HttpError(403, 'Solo un administrador puede hacer esto');
    }
    return run(adapter, args);
  }, { op: name });
}
