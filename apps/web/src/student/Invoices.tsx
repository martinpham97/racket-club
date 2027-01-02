import {
  formatMoney,
  type InvoiceStatus,
  type LedgerMethod,
  type ManualMethod,
  type PaymentDetails,
} from '@racket-club/core';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { formatWhen, useLang } from '../format';
import { PacksCard } from './Packs';

/** An invoice as `/api/me/invoices` returns it. */
interface InvoiceView {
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
  entries: LedgerEntry[];
}

/**
 * A payment (positive cents) or refund (negative); method `credit` is money taken from or moved
 * to the student's credit. Notes and names reach staff only (no name: the app made it).
 */
interface LedgerEntry {
  entryId: string;
  amountCents: number;
  method: LedgerMethod;
  recordedAt: string;
  note?: string | null;
  recordedByName?: string | null;
}

/** The student's credit, as `/me/credit` returns it. */
export interface CreditView {
  balanceCents: number;
  currency: string;
  timeZone: string;
  entries: Array<{
    entryId: string;
    amountCents: number;
    reason: 'cancellation' | 'overpayment' | 'booking' | 'refund';
    method: ManualMethod | null;
    recordedAt: string;
    note?: string | null;
    recordedByName?: string | null;
  }>;
}

/** How an entry reached the invoice: a method, a refund, or a move from or to credit. */
function entryLabel(t: (key: string) => string, e: LedgerEntry) {
  if (e.method === 'credit')
    return t(e.amountCents > 0 ? 'payments.fromCredit' : 'payments.toCredit');
  const method = t(`payments.methods.${e.method}`);
  return e.amountCents < 0 ? `${method} · ${t('payments.refund')}` : method;
}

/** Who recorded it and their note, for staff; nothing for what the app did itself. */
function StaffDetail({ name, note }: { name?: string | null; note?: string | null }) {
  const { t } = useLang();
  if (!name && !note) return null;
  return (
    <span className="rc-muted">
      {name && t('payments.admin.by', { name })}
      {name && note && ' · '}
      {note}
    </span>
  );
}

const statusKey: Record<InvoiceStatus, string> = {
  unpaid: 'payments.unpaid',
  part_paid: 'payments.partPaid',
  paid: 'payments.paid',
  overpaid: 'payments.overpaid',
  void: 'payments.void',
};

export function StatusBadge({ invoice }: { invoice: Pick<InvoiceView, 'status' | 'overdue'> }) {
  const { t } = useLang();
  return (
    <span className="rc-badges">
      <span className="rc-badge">{t(statusKey[invoice.status])}</span>
      {invoice.overdue && <span className="rc-badge rc-error">{t('payments.overdue')}</span>}
    </span>
  );
}

/** Each payment and refund on an invoice, oldest first; staff also see notes and who. */
export function LedgerEntries({
  invoice,
  staff = false,
}: {
  invoice: Pick<InvoiceView, 'entries' | 'currency' | 'timeZone'>;
  staff?: boolean;
}) {
  const { t, locale } = useLang();
  if (invoice.entries.length === 0) return null;
  return (
    <>
      <h4>{t('payments.history')}</h4>
      <ul className="rc-list">
        {invoice.entries.map((e) => (
          <li key={e.entryId} data-testid="ledger-entry">
            <span className="rc-line">
              <span>
                {formatWhen(e.recordedAt, invoice.timeZone, locale)} · {entryLabel(t, e)}
              </span>
              <span>
                {formatMoney({ cents: e.amountCents, currency: invoice.currency }, locale)}
              </span>
            </span>
            {staff && <StaffDetail name={e.recordedByName} note={e.note} />}
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * A student's credit and where it came from and went; staff also see notes and who. Nothing
 * shows for a student who never had any.
 */
export function CreditCard({ credit, staff = false }: { credit: CreditView; staff?: boolean }) {
  const { t, locale } = useLang();
  if (credit.entries.length === 0) return null;
  const money = (cents: number) => formatMoney({ cents, currency: credit.currency }, locale);
  return (
    <section className="rc-card" data-testid="credit">
      <h3>{t('payments.credit.balance', { amount: money(credit.balanceCents) })}</h3>
      <p className="rc-muted">{t('payments.credit.explain')}</p>
      <ul className="rc-list">
        {credit.entries.map((e) => (
          <li key={e.entryId} data-testid="credit-entry">
            <span className="rc-line">
              <span>
                {formatWhen(e.recordedAt, credit.timeZone, locale)} ·{' '}
                {t(`payments.credit.reasons.${e.reason}`)}
                {e.method && ` · ${t(`payments.methods.${e.method}`)}`}
              </span>
              <span>{money(e.amountCents)}</span>
            </span>
            {staff && <StaffDetail name={e.recordedByName} note={e.note} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The student's credit, then their invoices, newest first. */
export function Invoices() {
  const { t, locale } = useLang();
  const [view, setView] = useState<
    { invoices: InvoiceView[]; credit: CreditView } | 'failed' | null
  >(null);
  useEffect(() => {
    Promise.all([api<InvoiceView[]>('/me/invoices'), api<CreditView>('/me/credit')]).then(
      ([invoices, credit]) => setView({ invoices, credit }),
      () => setView('failed'),
    );
  }, []);

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;
  const { invoices } = view;

  return (
    <div className="rc-stack">
      <CreditCard credit={view.credit} />
      <PacksCard />
      <section className="rc-card" data-testid="invoices">
        <h2>{t('payments.title')}</h2>
        {invoices.length === 0 && <p>{t('payments.empty')}</p>}
        <ul className="rc-list">
          {invoices.map((i) => (
            <li key={i.invoiceId} data-testid="invoice">
              <Link to={`/payments/${i.invoiceId}`}>
                <strong>{i.reference}</strong>
              </Link>
              <span>{formatMoney({ cents: i.totalCents, currency: i.currency }, locale)}</span>
              <span className="rc-muted">
                {t('payments.due', { date: formatWhen(i.dueAt, i.timeZone, locale) })}
              </span>
              <StatusBadge invoice={i} />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** A value to type into a banking app, with a button that copies it. */
function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useLang();
  const [copied, setCopied] = useState(false);
  return (
    <>
      <dt>{label}</dt>
      <dd className="rc-row">
        <strong>{value}</strong>
        {navigator.clipboard && (
          <button
            type="button"
            className="rc-button rc-button-secondary"
            aria-label={`${t('payments.copy')} ${label}`}
            onClick={() =>
              void navigator.clipboard.writeText(value).then(
                () => setCopied(true),
                () => {},
              )
            }
          >
            {copied ? t('payments.copied') : t('payments.copy')}
          </button>
        )}
      </dd>
    </>
  );
}

/** One invoice: what it's for, and the coach's PayID and bank details with its reference. */
export function InvoicePage() {
  const { t, locale } = useLang();
  const { invoiceId = '' } = useParams();
  const [invoice, setInvoice] = useState<
    (InvoiceView & { payTo: PaymentDetails }) | 'failed' | null
  >(null);
  useEffect(() => {
    api<InvoiceView & { payTo: PaymentDetails }>(`/me/invoices/${invoiceId}`).then(setInvoice, () =>
      setInvoice('failed'),
    );
  }, [invoiceId]);

  const back = <Link to="/payments">{t('payments.back')}</Link>;
  if (invoice === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (invoice === 'failed') {
    return (
      <section className="rc-card">
        {back}
        <p className="rc-error">{t('payments.notFound')}</p>
      </section>
    );
  }

  const owing = invoice.status === 'unpaid' || invoice.status === 'part_paid';
  const { payId, bankAccount } = invoice.payTo;
  const money = (cents: number) => formatMoney({ cents, currency: invoice.currency }, locale);
  return (
    <section className="rc-card" data-testid="invoice-page">
      {back}
      <h2>{t('payments.invoice', { reference: invoice.reference })}</h2>
      <StatusBadge invoice={invoice} />
      <p className="rc-muted">
        {t('payments.due', { date: formatWhen(invoice.dueAt, invoice.timeZone, locale) })}
      </p>
      <ul className="rc-list">
        {invoice.lines.map((l) => (
          <li key={l.description} className="rc-line">
            <span>{l.description}</span>
            <span>{formatMoney(l.amount, locale)}</span>
          </li>
        ))}
        <li className="rc-line">
          <strong>{t('payments.total')}</strong>
          <strong>{money(invoice.totalCents)}</strong>
        </li>
        {invoice.paidCents !== 0 && (
          <li className="rc-line">
            <span>{t('payments.paidSoFar')}</span>
            <span>{money(invoice.paidCents)}</span>
          </li>
        )}
        {owing && invoice.paidCents > 0 && (
          <li className="rc-line">
            <strong>{t('payments.leftToPay')}</strong>
            <strong>{money(invoice.totalCents - invoice.paidCents)}</strong>
          </li>
        )}
      </ul>
      <LedgerEntries invoice={invoice} />

      {owing && (
        <>
          <h3>{t('payments.howToPay')}</h3>
          {payId || bankAccount ? (
            <>
              <p className="rc-notice">
                {t('payments.useReference', { reference: invoice.reference })}
              </p>
              <dl className="rc-fields">
                <CopyField label={t('payments.reference')} value={invoice.reference} />
                {payId && <CopyField label={t('payments.payId')} value={payId} />}
                {bankAccount && (
                  <>
                    <CopyField label={t('payments.accountName')} value={bankAccount.accountName} />
                    <CopyField label={t('payments.bsb')} value={bankAccount.bsb} />
                    <CopyField
                      label={t('payments.accountNumber')}
                      value={bankAccount.accountNumber}
                    />
                  </>
                )}
              </dl>
            </>
          ) : (
            <p>{t('payments.askCoach')}</p>
          )}
        </>
      )}
    </section>
  );
}
