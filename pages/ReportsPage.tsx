// ============================================================================
// DineroYa — Reportes avanzados y exportación (contabilidad y analítica)
// ============================================================================
import React, { useMemo, useState } from 'react';
import { BarChart3, Download, FileSpreadsheet } from 'lucide-react';
import { useData } from '../context/DataContext';
import { Btn, Card, Field, PageHeader, inputCls } from '../components/ui';
import { daysBetween, fmtDate, fmtMoney, todayISO } from '../lib/format';
import { loanOutstanding } from '../lib/engine';
import {
  CREDIT_APPLICATION_STATUS_LABELS, FREQUENCY_LABELS, INSTALLMENT_STATUS_LABELS, LOAN_STATUS_LABELS, paymentMethodLabel,
} from '../types';

type ReportId =
  | 'resumen' | 'recaudos' | 'arqueo' | 'cartera' | 'mora' | 'desembolsos' | 'renovaciones' | 'solicitudes';

const REPORTS: { id: ReportId; label: string; hint: string }[] = [
  { id: 'resumen', label: 'Resumen contable', hint: 'Capital colocado, recaudo y cartera del rango' },
  { id: 'recaudos', label: 'Recaudos', hint: 'Cada pago con método y cobrador' },
  { id: 'arqueo', label: 'Cierre de recaudos', hint: 'Efectivo y otros medios por cobrador, para cuadrar la caja del día' },
  { id: 'cartera', label: 'Cartera', hint: 'Saldo por préstamo y estado' },
  { id: 'mora', label: 'Mora', hint: 'Cuotas vencidas y días de atraso' },
  { id: 'desembolsos', label: 'Préstamos otorgados', hint: 'Desembolsos del rango' },
  {
    id: 'renovaciones',
    label: 'Renovaciones y clientes recurrentes',
    hint: 'Clientes con 1, 2 o 3+ préstamos: ticket promedio, cuántos repiten y si pagan mejor o peor que los nuevos',
  },
  {
    id: 'solicitudes',
    label: 'Solicitudes de crédito',
    hint: 'Aprobadas vs rechazadas, monto solicitado vs aprobado y tiempo de respuesta',
  },
];

const monthStart = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
};

const csvCell = (value: string | number) => `"${String(value ?? '').replace(/"/g, '""')}"`;

const downloadCsv = (filename: string, headers: string[], rows: (string | number)[][]) => {
  const csv = [headers.map(csvCell).join(';'), ...rows.map(r => r.map(csvCell).join(';'))].join('\r\n');
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
};

export const ReportsPage: React.FC = () => {
  const { payments, loans, installments, clients, profiles, applications, settings, paymentMethods } = useData();
  const cur = settings.currency;

  const [report, setReport] = useState<ReportId>('resumen');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(todayISO());

  const clientName = (id: string) => clients.find(c => c.id === id)?.name ?? '—';
  const collectorName = (id?: string | null) => (id ? profiles.find(p => p.id === id)?.fullName ?? '—' : 'Sin cobrador');
  const inRange = (date: string) => (!from || date >= from) && (!to || date <= to);
  const money = (v: number) => fmtMoney(v, cur);
  const num = (v: number) => v.toLocaleString('es');
  const pct = (v: number | null) => (v === null || !Number.isFinite(v) ? '—' : `${v.toFixed(0)}%`);

  // Una celda de dinero lleva símbolo y separador de miles; un número simple
  // (cuotas, días de mora, cantidad de pagos) se muestra tal cual.
  type MoneyCell = { money: number };
  type Cell = string | number | MoneyCell;
  const m = (v: number): MoneyCell => ({ money: v });

  const { headers, rows, totals } = useMemo<{
    headers: string[];
    rows: Cell[][];
    totals: (string | number)[][];
  }>(() => {
    if (report === 'recaudos') {
      const list = payments
        .filter(p => inRange(p.paymentDate))
        .sort((a, b) => a.paymentDate.localeCompare(b.paymentDate));
      const total = list.filter(p => !p.notes?.includes('ANULADO')).reduce((a, p) => a + p.amount, 0);
      return {
        headers: ['Fecha', 'Cliente', 'Método', 'Cobrador', 'Monto', 'Estado'],
        rows: list.map(p => [
          p.paymentDate, clientName(p.clientId), paymentMethodLabel(p.method, paymentMethods),
          collectorName(p.receivedBy), m(p.amount), p.notes?.includes('ANULADO') ? 'Anulado' : 'Vigente',
        ]),
        totals: [['Total recaudado', money(total)]],
      };
    }

    if (report === 'arqueo') {
      const isCash = (method: string) => {
        const label = paymentMethodLabel(method, paymentMethods).toLowerCase();
        return method === 'cash' || label.includes('efectivo');
      };
      const live = payments.filter(p => inRange(p.paymentDate) && !p.notes?.includes('ANULADO'));
      const voided = payments.filter(p => inRange(p.paymentDate) && p.notes?.includes('ANULADO'));

      const byCollector = new Map<string, { cash: number; other: number; count: number; voided: number }>();
      const bucket = (key: string) => {
        const acc = byCollector.get(key) ?? { cash: 0, other: 0, count: 0, voided: 0 };
        byCollector.set(key, acc);
        return acc;
      };
      live.forEach(p => {
        const acc = bucket(p.receivedBy ?? 'none');
        if (isCash(p.method)) acc.cash += p.amount;
        else acc.other += p.amount;
        acc.count += 1;
      });
      voided.forEach(p => { bucket(p.receivedBy ?? 'none').voided += 1; });

      const list = [...byCollector.entries()].sort((a, b) => (b[1].cash + b[1].other) - (a[1].cash + a[1].other));
      const totalCash = list.reduce((acc, [, v]) => acc + v.cash, 0);
      const totalOther = list.reduce((acc, [, v]) => acc + v.other, 0);

      return {
        headers: ['Cobrador', 'Efectivo', 'Otros medios', 'Total', 'Pagos', 'Anulados'],
        rows: list.map(([key, v]) => [
          key === 'none' ? 'Sin cobrador' : collectorName(key),
          m(v.cash), m(v.other), m(v.cash + v.other), v.count, v.voided,
        ]),
        totals: [
          ['Total en efectivo', money(totalCash)],
          ['Total otros medios', money(totalOther)],
          ['Total del rango', money(totalCash + totalOther)],
        ],
      };
    }

    if (report === 'cartera') {
      const list = loans.filter(l => l.status !== 'cancelled');
      const total = list.reduce((a, l) => a + loanOutstanding(l.id, installments), 0);
      return {
        headers: ['Cliente', 'Estado', 'Desembolso', 'Saldo pendiente', 'Cuotas pendientes', 'Próxima cuota'],
        rows: list.map(l => {
          const pending = installments
            .filter(i => i.loanId === l.id && i.status !== 'paid' && i.status !== 'waived')
            .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
          return [
            clientName(l.clientId), LOAN_STATUS_LABELS[l.status], m(l.principal),
            m(loanOutstanding(l.id, installments)), pending.length, pending[0]?.dueDate ?? '—',
          ];
        }),
        totals: [['Total en calle', money(total)]],
      };
    }

    if (report === 'mora') {
      const today = todayISO();
      const list = installments
        .filter(i => i.status !== 'paid' && i.status !== 'waived' && i.dueDate < today)
        .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
      const total = list.reduce((a, i) => a + (i.amountDue - i.amountPaid), 0);
      return {
        headers: ['Cliente', 'Cuota', 'Vence', 'Días de mora', 'Estado', 'Saldo vencido'],
        rows: list.map(i => {
          const loan = loans.find(l => l.id === i.loanId);
          return [
            loan ? clientName(loan.clientId) : '—', `#${i.installmentNumber}`, i.dueDate,
            daysBetween(i.dueDate, today), INSTALLMENT_STATUS_LABELS[i.status], m(i.amountDue - i.amountPaid),
          ];
        }),
        totals: [['Total vencido', money(total)]],
      };
    }

    if (report === 'desembolsos') {
      const list = loans.filter(l => inRange(l.createdAt.slice(0, 10)) && l.status !== 'cancelled');
      const principal = list.reduce((a, l) => a + l.principal, 0);
      const interest = list.reduce((a, l) => a + l.totalInterest, 0);
      return {
        headers: ['Fecha', 'Cliente', 'Monto', 'Interés', 'Total a pagar', 'Cuotas', 'Frecuencia'],
        rows: list.map(l => [
          l.createdAt.slice(0, 10), clientName(l.clientId), m(l.principal), m(l.totalInterest),
          m(l.totalDue), l.installmentsCount, FREQUENCY_LABELS[l.frequency],
        ]),
        totals: [['Total colocado', money(principal)], ['Interés proyectado', money(interest)]],
      };
    }

    if (report === 'renovaciones') {
      const today = todayISO();
      const liveLoans = loans.filter(l => l.status !== 'cancelled');

      // Un registro por cliente con su historial completo de préstamos.
      const byClient = new Map<string, typeof liveLoans>();
      liveLoans.forEach(l => {
        const list = byClient.get(l.clientId) ?? [];
        list.push(l);
        byClient.set(l.clientId, list);
      });

      type Segment = { clients: number; loans: number; principal: number; onTime: number; late: number };
      const emptySegment = (): Segment => ({ clients: 0, loans: 0, principal: 0, onTime: 0, late: 0 });
      const segments = new Map<string, Segment>();
      const bucketOf = (count: number) => (count >= 3 ? '3+' : String(count));

      for (const list of byClient.values()) {
        const bucket = bucketOf(list.length);
        const acc = segments.get(bucket) ?? emptySegment();
        acc.clients += 1;
        acc.loans += list.length;
        acc.principal += list.reduce((a, l) => a + l.principal, 0);
        list.forEach(l => {
          installments
            .filter(i => i.loanId === l.id && i.status !== 'waived')
            .forEach(i => {
              if (i.status === 'paid') {
                if (i.paidAt && i.paidAt.slice(0, 10) > i.dueDate) acc.late += 1;
                else acc.onTime += 1;
              } else if (i.dueDate < today) acc.late += 1;
            });
        });
        segments.set(bucket, acc);
      }

      // Pago "al día": cuotas pagadas en fecha sobre las ya vencidas o pagadas.
      const rateOf = (s: Segment) => {
        const total = s.onTime + s.late;
        return total ? (s.onTime / total) * 100 : null;
      };
      const baseRate = rateOf(segments.get('1') ?? emptySegment());

      const rowsOut: Cell[][] = ['1', '2', '3+']
        .filter(bucket => segments.has(bucket))
        .map(bucket => {
          const s = segments.get(bucket)!;
          const rate = rateOf(s);
          const label = bucket === '1' ? '1 préstamo (nuevos)' : bucket === '2' ? '2 préstamos' : '3 o más préstamos';
          let vs = 'Base';
          if (bucket !== '1') {
            if (rate === null || baseRate === null) vs = '—';
            else {
              const diff = Math.round(rate - baseRate);
              vs = diff === 0 ? 'Igual' : diff > 0 ? `Mejor (+${diff} pts)` : `Peor (${diff} pts)`;
            }
          }
          return [label, s.clients, s.loans, m(s.principal / s.loans), m(s.principal), pct(rate), vs];
        });

      const totalClients = byClient.size;
      const repeat = [...byClient.values()].filter(list => list.length >= 2).length;
      const totalPrincipal = liveLoans.reduce((a, l) => a + l.principal, 0);

      return {
        headers: ['Segmento', 'Clientes', 'Préstamos', 'Ticket promedio', 'Monto colocado', 'Cuotas al día', 'Pago vs. nuevos'],
        rows: rowsOut,
        totals: [
          ['Clientes con préstamos', num(totalClients)],
          ['Clientes que repiten (2+)', `${num(repeat)} · ${pct(totalClients ? (repeat / totalClients) * 100 : null)}`],
          ['Ticket promedio general', money(liveLoans.length ? totalPrincipal / liveLoans.length : 0)],
        ],
      };
    }

    if (report === 'solicitudes') {
      const today = todayISO();
      const list = applications
        .filter(a => inRange(a.createdAt.slice(0, 10)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const approved = list.filter(a => a.status === 'approved');
      const rejected = list.filter(a => a.status === 'rejected');
      const pending = list.filter(a => a.status === 'pending');
      const decided = approved.length + rejected.length;
      const requested = list.reduce((a, x) => a + x.requestedAmount, 0);
      const granted = approved.reduce((a, x) => a + (x.approvedAmount ?? x.requestedAmount), 0);
      const waitDays = (x: { createdAt: string; updatedAt: string; status: string }) => {
        const end = x.status === 'pending' ? today : x.updatedAt.slice(0, 10);
        return Math.max(0, daysBetween(x.createdAt.slice(0, 10), end));
      };
      const avgWait = decided
        ? [...approved, ...rejected].reduce((a, x) => a + waitDays(x), 0) / decided
        : null;

      return {
        headers: ['Fecha', 'Solicitante', 'Estado', 'Solicitado', 'Aprobado', 'Días de respuesta', 'Nota'],
        rows: list.map(x => [
          x.createdAt.slice(0, 10),
          x.applicantName,
          CREDIT_APPLICATION_STATUS_LABELS[x.status],
          m(x.requestedAmount),
          x.status === 'approved' ? m(x.approvedAmount ?? x.requestedAmount) : '—',
          waitDays(x),
          x.reviewNotes ?? x.purpose ?? '—',
        ]),
        totals: [
          ['Aprobadas', num(approved.length)],
          ['Rechazadas', num(rejected.length)],
          ['Pendientes', num(pending.length)],
          ['Tasa de aprobación', pct(decided ? (approved.length / decided) * 100 : null)],
          ['Total solicitado', money(requested)],
          ['Total aprobado', money(granted)],
          ['Demanda no atendida', money(requested - granted)],
          ['Respuesta promedio', avgWait === null ? '—' : `${avgWait.toFixed(1)} día(s)`],
        ],
      };
    }

    // Resumen contable
    const live = payments.filter(p => !p.notes?.includes('ANULADO'));
    const collected = live.filter(p => inRange(p.paymentDate)).reduce((a, p) => a + p.amount, 0);
    const placed = loans.filter(l => inRange(l.createdAt.slice(0, 10)) && l.status !== 'cancelled');
    const principal = placed.reduce((a, l) => a + l.principal, 0);
    const interest = placed.reduce((a, l) => a + l.totalInterest, 0);
    const outstanding = loans
      .filter(l => l.status !== 'cancelled')
      .reduce((a, l) => a + loanOutstanding(l.id, installments), 0);
    const overdue = installments
      .filter(i => i.status !== 'paid' && i.status !== 'waived' && i.dueDate < todayISO())
      .reduce((a, i) => a + (i.amountDue - i.amountPaid), 0);
    return {
      headers: ['Concepto', 'Valor'],
      rows: [
        ['Capital colocado en el rango', money(principal)],
        ['Interés proyectado en el rango', money(interest)],
        ['Recaudado en el rango', money(collected)],
        ['Saldo en calle (hoy)', money(outstanding)],
        ['Cartera vencida (hoy)', money(overdue)],
        ['Préstamos desembolsados', num(placed.length)],
        ['Pagos registrados en el rango', num(live.filter(p => inRange(p.paymentDate)).length)],
      ],
      totals: [] as (string | number)[][],
    };
  }, [report, from, to, payments, loans, installments, clients, profiles, applications, paymentMethods]);

  const active = REPORTS.find(r => r.id === report)!;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        title="Reportes"
        subtitle="Cifras del negocio listas para contabilidad, con exportación a Excel"
        actions={
          <Btn
            onClick={() => downloadCsv(
              `dineroya_${report}_${from}_${to}.csv`,
              headers,
              rows.map(r => r.map(c => (typeof c === 'object' ? c.money : c))),
            )}
            className="flex items-center gap-2"
          >
            <Download className="w-4 h-4" /> Exportar CSV
          </Btn>
        }
      />

      <Card className="p-6 lg:p-8">
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
          <Field label="Reporte">
            <select value={report} onChange={e => setReport(e.target.value as ReportId)} className={inputCls}>
              {REPORTS.map(r => <option key={r.id} value={r.id}>{r.label}</option>)}
            </select>
          </Field>
          <Field label="Desde">
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className={inputCls} />
          </Field>
          <Field label="Hasta">
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className={inputCls} />
          </Field>
          <div className="flex items-end">
            <p className="text-[11px] font-bold text-slate-400 leading-relaxed">{active.hint}</p>
          </div>
        </div>
      </Card>

      <Card className="p-2 lg:p-4 overflow-x-auto">
        <div className="flex items-center gap-3 px-4 py-3">
          <BarChart3 className="w-4 h-4 text-indigo-500" />
          <p className="font-black text-slate-900 text-sm">{active.label}</p>
          <p className="text-[11px] font-bold text-slate-400 uppercase tracking-widest ml-auto">
            {fmtDate(from)} — {fmtDate(to)} · {rows.length} fila(s)
          </p>
        </div>
        <table className="w-full min-w-[700px]">
          <thead>
            <tr className="text-[10px] font-black text-slate-400 uppercase tracking-widest text-left">
              {headers.map(h => <th key={h} className="px-4 py-3">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, idx) => (
              <tr key={idx} className="border-t border-slate-100 text-sm font-bold text-slate-700">
                {row.map((cell, i) => (
                  <td
                    key={i}
                    className={`px-4 py-2.5 ${typeof cell === 'string' ? '' : 'text-right whitespace-nowrap tabular-nums'}`}
                  >
                    {typeof cell === 'object' ? money(cell.money) : typeof cell === 'number' ? num(cell) : cell}
                  </td>
                ))}
              </tr>
            ))}
            {rows.length === 0 && (
              <tr>
                <td colSpan={headers.length} className="px-4 py-10 text-center text-sm font-bold text-slate-400">
                  No hay datos en ese rango.
                </td>
              </tr>
            )}
          </tbody>
        </table>
        {totals.length > 0 && (
          <div className="flex flex-wrap gap-6 px-4 py-4 border-t border-slate-100">
            {totals.map(([label, value]) => (
              <div key={String(label)}>
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">{label}</p>
                <p className="font-black text-slate-900">{value}</p>
              </div>
            ))}
          </div>
        )}
      </Card>

      <p className="text-[11px] font-bold text-slate-400 flex items-center gap-2">
        <FileSpreadsheet className="w-4 h-4" /> El CSV se abre directamente en Excel (separador ; y codificación UTF-8).
      </p>
    </div>
  );
};
