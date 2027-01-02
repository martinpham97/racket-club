import { formatMoney, type InvoiceStatus } from '@racket-club/core';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, download } from '../api';
import { formatWhen, useLang } from '../format';
import { StatusBadge } from '../student/Invoices';

/** `/admin/invoices/unpaid`: what is owed, soonest due first. */
interface UnpaidView {
  timeZone: string;
  invoices: Array<{
    invoiceId: string;
    reference: string;
    userId: string;
    studentName: string;
    currency: string;
    owingCents: number;
    dueAt: string;
    status: InvoiceStatus;
    overdue: boolean;
  }>;
}

/** Every invoice still owed, for chasing at the court; the coach can download the books. */
export function Unpaid({ canExport }: { canExport: boolean }) {
  const { t, locale } = useLang();
  const [view, setView] = useState<UnpaidView | 'failed' | null>(null);
  const [exportFailed, setExportFailed] = useState(false);
  useEffect(() => {
    api<UnpaidView>('/admin/invoices/unpaid').then(setView, () => setView('failed'));
  }, []);

  const save = (scope: 'unpaid' | 'all') =>
    download(`/admin/invoices/export.csv?scope=${scope}`).then(
      () => setExportFailed(false),
      () => setExportFailed(true),
    );

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;
  return (
    <section className="rc-card" data-testid="unpaid">
      <h2>{t('owed.title')}</h2>
      {canExport && (
        <span className="rc-actions">
          <button type="button" className="rc-button" onClick={() => void save('unpaid')}>
            {t('owed.exportOwed')}
          </button>
          <button
            type="button"
            className="rc-button rc-button-secondary"
            onClick={() => void save('all')}
          >
            {t('owed.exportAll')}
          </button>
        </span>
      )}
      {exportFailed && <p className="rc-error">{t('owed.exportFailed')}</p>}
      {view.invoices.length === 0 && <p>{t('owed.empty')}</p>}
      <ul className="rc-list">
        {view.invoices.map((i) => (
          <li key={i.invoiceId} data-testid="unpaid-invoice">
            <span className="rc-line">
              <Link to={`/admin/students/${i.userId}/payments`}>{i.studentName}</Link>
              <strong>
                {t('owed.owing', {
                  amount: formatMoney({ cents: i.owingCents, currency: i.currency }, locale),
                })}
              </strong>
            </span>
            <span className="rc-muted">
              {i.reference} ·{' '}
              {t('payments.due', { date: formatWhen(i.dueAt, view.timeZone, locale) })}
            </span>
            <StatusBadge invoice={i} />
          </li>
        ))}
      </ul>
    </section>
  );
}
