import {
  formatMoney,
  formatMoneyInput,
  type InvoiceStatus,
  MANUAL_METHODS,
  type ManualMethod,
  parseMoneyInput,
} from '@racket-club/core';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { ApiError, api } from '../api';
import { formatWhen, useLang } from '../format';
import { LedgerEntries, StatusBadge } from '../student/Invoices';

/** An invoice as `/admin/students/:userId/invoices` returns it. */
export interface AdminInvoice {
  invoiceId: string;
  reference: string;
  currency: string;
  lines: Array<{ description: string; amount: { cents: number; currency: string } }>;
  totalCents: number;
  paidCents: number;
  dueAt: string;
  status: InvoiceStatus;
  overdue: boolean;
  timeZone: string;
  entries: Array<{
    entryId: string;
    amountCents: number;
    method: ManualMethod;
    recordedAt: string;
    note: string | null;
    recordedByName: string;
  }>;
}

interface StudentInvoices {
  student: { userId: string; name: string; email: string };
  invoices: AdminInvoice[];
}

/**
 * One student's invoices for the coach and staff: what each is for, what has been paid, and a
 * form to record money received (or, for the coach, paid back).
 */
export function StudentPayments({ canRefund }: { canRefund: boolean }) {
  const { t, locale } = useLang();
  const { userId = '' } = useParams();
  const [view, setView] = useState<StudentInvoices | 'failed' | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api<StudentInvoices>(`/admin/students/${userId}/invoices`));
    } catch {
      setView('failed');
    }
  }, [userId]);
  useEffect(() => void load(), [load]);

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;

  return (
    <section className="rc-stack" data-testid="student-payments">
      <header className="rc-card">
        <h2>{t('payments.admin.title', { name: view.student.name })}</h2>
        <span className="rc-muted">{view.student.email}</span>
      </header>
      {view.invoices.length === 0 && <p className="rc-card">{t('payments.admin.noInvoices')}</p>}
      {view.invoices.map((inv) => {
        const money = (cents: number) => formatMoney({ cents, currency: inv.currency }, locale);
        return (
          <article key={inv.invoiceId} className="rc-card" data-testid="admin-invoice">
            <h3>{inv.reference}</h3>
            <StatusBadge invoice={inv} />
            <span className="rc-muted">
              {t('payments.due', { date: formatWhen(inv.dueAt, inv.timeZone, locale) })}
            </span>
            <ul className="rc-list">
              {inv.lines.map((l) => (
                <li key={l.description} className="rc-line">
                  <span>{l.description}</span>
                  <span>{formatMoney(l.amount, locale)}</span>
                </li>
              ))}
              <li className="rc-line">
                <strong>{t('payments.total')}</strong>
                <strong>{money(inv.totalCents)}</strong>
              </li>
              <li className="rc-line">
                <span>{t('payments.paidSoFar')}</span>
                <span>{money(inv.paidCents)}</span>
              </li>
            </ul>
            <LedgerEntries invoice={inv} staff />
            <LedgerForm invoice={inv} userId={userId} canRefund={canRefund} onSaved={load} />
          </article>
        );
      })}
    </section>
  );
}

/** What is still owed, ready to record as the next payment (blank once nothing is). */
function owingInput(inv: Pick<AdminInvoice, 'totalCents' | 'paidCents'>) {
  const owing = inv.totalCents - inv.paidCents;
  return owing > 0 ? formatMoneyInput(owing) : '';
}

/** A fresh id per entry: a resend of the same form (a double tap, a retry) records it once. */
const newEntryId = () => crypto.randomUUID();

function LedgerForm({
  invoice,
  userId,
  canRefund,
  onSaved,
}: {
  invoice: AdminInvoice;
  userId: string;
  canRefund: boolean;
  onSaved: () => Promise<void>;
}) {
  const { t } = useLang();
  const [amount, setAmount] = useState(() => owingInput(invoice));
  const [method, setMethod] = useState<ManualMethod>('cash');
  const [note, setNote] = useState('');
  // One pending id per kind, so a refund never replays a payment that used the same id.
  const fresh = () => ({ payments: newEntryId(), refunds: newEntryId() });
  const [entryIds, setEntryIds] = useState(fresh);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function save(kind: 'payments' | 'refunds', e?: FormEvent) {
    e?.preventDefault();
    const cents = parseMoneyInput(amount);
    if (!cents) return setMessage({ text: t('payments.admin.amountInvalid'), error: true });
    try {
      const updated = await api<AdminInvoice>(
        `/admin/students/${userId}/invoices/${invoice.invoiceId}/${kind}`,
        {
          method: 'POST',
          body: JSON.stringify({ entryId: entryIds[kind], amountCents: cents, method, note }),
        },
      );
      setAmount(owingInput(updated));
      setEntryIds(fresh());
      setNote('');
      setMessage({
        text: t(kind === 'payments' ? 'payments.admin.recorded' : 'payments.admin.refunded'),
        error: false,
      });
      await onSaved();
    } catch (err) {
      const reason = err instanceof ApiError ? err.body.error : undefined;
      const key =
        reason === 'more-than-paid'
          ? 'payments.admin.moreThanPaid'
          : reason === 'void'
            ? 'payments.admin.void'
            : 'payments.admin.failed';
      setMessage({ text: t(key), error: true });
    }
  }

  return (
    <form className="rc-actions" onSubmit={(e) => void save('payments', e)}>
      <label className="rc-field">
        <span>{t('payments.admin.amount')}</span>
        <input
          inputMode="decimal"
          value={amount}
          onChange={(e) => {
            setAmount(e.target.value);
            setEntryIds(fresh());
          }}
        />
      </label>
      <label className="rc-field">
        <span>{t('payments.admin.method')}</span>
        <select value={method} onChange={(e) => setMethod(e.target.value as ManualMethod)}>
          {MANUAL_METHODS.map((m) => (
            <option key={m} value={m}>
              {t(`payments.methods.${m}`)}
            </option>
          ))}
        </select>
      </label>
      <label className="rc-field">
        <span>{t('payments.admin.note')}</span>
        <input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </label>
      {invoice.status !== 'void' && (
        <button type="submit" className="rc-button">
          {t('payments.admin.record')}
        </button>
      )}
      {canRefund && invoice.paidCents > 0 && (
        <button
          type="button"
          className="rc-button rc-button-secondary"
          onClick={() => void save('refunds')}
        >
          {t('payments.admin.recordRefund')}
        </button>
      )}
      {message && (
        <span role="status" className={message.error ? 'rc-error' : 'rc-success'}>
          {message.text}
        </span>
      )}
    </form>
  );
}
