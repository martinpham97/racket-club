import {
  formatMoney,
  formatMoneyInput,
  type InvoiceStatus,
  type LedgerMethod,
  MANUAL_METHODS,
  type ManualMethod,
  parseMoneyInput,
} from '@racket-club/core';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router';
import { ApiError, api } from '../api';
import { formatWhen, useLang } from '../format';
import { CreditCard, type CreditView, LedgerEntries, StatusBadge } from '../student/Invoices';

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
    method: LedgerMethod;
    recordedAt: string;
    note: string | null;
    /** Null for what the app did itself (credit taken or given). */
    recordedByName: string | null;
  }>;
}

interface StudentInvoices {
  student: { userId: string; name: string; email: string };
  invoices: AdminInvoice[];
  credit: CreditView;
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
  const base = `/admin/students/${userId}/invoices`;

  return (
    <section className="rc-stack" data-testid="student-payments">
      <header className="rc-card">
        <h2>{t('payments.admin.title', { name: view.student.name })}</h2>
        <span className="rc-muted">{view.student.email}</span>
      </header>
      {view.credit.entries.length > 0 && (
        <div data-testid="admin-credit">
          <CreditCard credit={view.credit} staff />
          {canRefund && view.credit.balanceCents > 0 && (
            <LedgerForm
              initialAmount={owingInput(view.credit.balanceCents)}
              actions={[
                {
                  path: `/admin/students/${userId}/credit/refunds`,
                  label: t('payments.admin.refundCredit'),
                  done: t('payments.admin.creditRefunded'),
                  next: (res: { balanceCents: number }) => owingInput(res.balanceCents),
                },
              ]}
              onSaved={load}
            />
          )}
        </div>
      )}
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
            <LedgerForm
              initialAmount={owingInput(inv.totalCents - inv.paidCents)}
              actions={[
                ...(inv.status !== 'void'
                  ? [
                      {
                        path: `${base}/${inv.invoiceId}/payments`,
                        label: t('payments.admin.record'),
                        done: t('payments.admin.recorded'),
                        next: (res: AdminInvoice) => owingInput(res.totalCents - res.paidCents),
                      },
                    ]
                  : []),
                ...(canRefund && inv.paidCents > 0
                  ? [
                      {
                        path: `${base}/${inv.invoiceId}/refunds`,
                        label: t('payments.admin.recordRefund'),
                        done: t('payments.admin.refunded'),
                        next: (res: AdminInvoice) => owingInput(res.totalCents - res.paidCents),
                      },
                    ]
                  : []),
              ]}
              onSaved={load}
            />
          </article>
        );
      })}
    </section>
  );
}

/** An amount ready to record next: what is owed or held (blank once nothing is). */
const owingInput = (cents: number) => (cents > 0 ? formatMoneyInput(cents) : '');

/** A fresh id per entry: a resend of the same form (a double tap, a retry) records it once. */
const newEntryId = () => crypto.randomUUID();

/** One thing the form can record: the first is the form's submit, the rest are extra buttons. */
interface LedgerAction {
  path: string;
  label: string;
  /** Shown once it is saved. */
  done: string;
  /** The amount to offer next, from the response. */
  next: (response: never) => string;
}

const errorKeys: Record<string, string> = {
  'more-than-paid': 'payments.admin.moreThanPaid',
  'more-than-credit': 'payments.admin.moreThanCredit',
  void: 'payments.admin.void',
};

/**
 * Amount, method and note, sent to one of `actions`. The amount starts at what is owed (or held)
 * and, after each save, is what is left by the saved response (not the reload, which can land
 * after the coach has typed the next amount).
 */
function LedgerForm({
  initialAmount,
  actions,
  onSaved,
}: {
  initialAmount: string;
  actions: LedgerAction[];
  onSaved: () => Promise<void>;
}) {
  const { t } = useLang();
  const [amount, setAmount] = useState(initialAmount);
  const [method, setMethod] = useState<ManualMethod>('cash');
  const [note, setNote] = useState('');
  // One pending id per action, so a refund never replays a payment that used the same id.
  const fresh = () => Object.fromEntries(actions.map((a) => [a.path, newEntryId()]));
  const [entryIds, setEntryIds] = useState(fresh);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function save(action: LedgerAction, e?: FormEvent) {
    e?.preventDefault();
    const cents = parseMoneyInput(amount);
    if (!cents) return setMessage({ text: t('payments.admin.amountInvalid'), error: true });
    try {
      const response = await api<never>(action.path, {
        method: 'POST',
        body: JSON.stringify({
          entryId: entryIds[action.path] ?? newEntryId(),
          amountCents: cents,
          method,
          note,
        }),
      });
      setAmount(action.next(response));
      setEntryIds(fresh());
      setNote('');
      setMessage({ text: action.done, error: false });
      await onSaved();
    } catch (err) {
      const reason = err instanceof ApiError ? String(err.body.error) : '';
      setMessage({ text: t(errorKeys[reason] ?? 'payments.admin.failed'), error: true });
    }
  }

  const [primary, ...more] = actions;
  if (!primary) return null;
  return (
    <form className="rc-actions" onSubmit={(e) => void save(primary, e)}>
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
      <button type="submit" className="rc-button">
        {primary.label}
      </button>
      {more.map((a) => (
        <button
          key={a.path}
          type="button"
          className="rc-button rc-button-secondary"
          onClick={() => void save(a)}
        >
          {a.label}
        </button>
      ))}
      {message && (
        <span role="status" className={message.error ? 'rc-error' : 'rc-success'}>
          {message.text}
        </span>
      )}
    </form>
  );
}
