import {
  formatMoney,
  type InvoiceStatus,
  type ManualMethod,
  type PaymentDetails,
} from '@racket-club/core';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { formatWhen, useLang } from '../format';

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

/** A payment (positive cents) or refund (negative); notes and names reach staff only. */
interface LedgerEntry {
  entryId: string;
  amountCents: number;
  method: ManualMethod;
  recordedAt: string;
  note?: string | null;
  recordedByName?: string;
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
                {formatWhen(e.recordedAt, invoice.timeZone, locale)} ·{' '}
                {t(`payments.methods.${e.method}`)}
                {e.amountCents < 0 && ` · ${t('payments.refund')}`}
              </span>
              <span>
                {formatMoney({ cents: e.amountCents, currency: invoice.currency }, locale)}
              </span>
            </span>
            {staff && (
              <span className="rc-muted">
                {t('payments.admin.by', { name: e.recordedByName })}
                {e.note && ` · ${e.note}`}
              </span>
            )}
          </li>
        ))}
      </ul>
    </>
  );
}

/** The student's invoices, newest first. */
export function Invoices() {
  const { t, locale } = useLang();
  const [invoices, setInvoices] = useState<InvoiceView[] | 'failed' | null>(null);
  useEffect(() => {
    api<InvoiceView[]>('/me/invoices').then(setInvoices, () => setInvoices('failed'));
  }, []);

  if (invoices === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (invoices === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;

  return (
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
