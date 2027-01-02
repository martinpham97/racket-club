import { formatMoney, type PackState } from '@racket-club/core';
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { ApiError, api } from '../api';
import { className, formatWhen, useLang } from '../format';

/** `/packs`: what is on sale, and the student's own packs with where each stands. */
interface PacksView {
  forSale: Array<{
    packId: string;
    name: { en: string; vi: string | null };
    sessions: number;
    priceCents: number;
    currency: string;
    validityDays: number;
  }>;
  mine: Array<{
    holdingId: string;
    name: { en: string; vi: string | null };
    sessionsTotal: number;
    sessionsLeft: number;
    invoiceId: string;
    expiresAt: string;
    state: PackState;
  }>;
  timeZone: string;
}

/** A fresh id per purchase: a double tap or a resend buys one pack. */
const newHoldingId = () => crypto.randomUUID();

/** The student's class packs and the packs they can buy; nothing if the coach sells none. */
export function PacksCard() {
  const { t, lang, locale } = useLang();
  const navigate = useNavigate();
  const [view, setView] = useState<PacksView | null>(null);
  const [holdingId, setHoldingId] = useState(newHoldingId);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setView(await api<PacksView>('/packs').catch(() => null));
  }, []);
  useEffect(() => void load(), [load]);

  if (!view || (view.forSale.length === 0 && view.mine.length === 0)) return null;

  async function buy(packId: string) {
    try {
      const res = await api<{ invoice: { invoiceId: string } }>(`/packs/${packId}/buy`, {
        method: 'POST',
        body: JSON.stringify({ holdingId }),
      });
      setHoldingId(newHoldingId());
      navigate(`/payments/${res.invoice.invoiceId}`);
    } catch (err) {
      const offSale = err instanceof ApiError && err.body.error === 'not-on-sale';
      setError(t(offSale ? 'packs.notOnSale' : 'packs.failed'));
      await load();
    }
  }

  return (
    <section className="rc-card" data-testid="packs">
      <h2>{t('packs.title')}</h2>
      {view.mine.length > 0 && (
        <>
          <h3>{t('packs.mine')}</h3>
          <ul className="rc-list">
            {view.mine.map((h) => (
              <li key={h.holdingId} data-testid="my-pack">
                <strong>{className(h, lang)}</strong>
                <span className="rc-badge">{t(`packs.states.${h.state}`)}</span>
                <span>{t('packs.left', { left: h.sessionsLeft, total: h.sessionsTotal })}</span>
                <span className="rc-muted">
                  {t('packs.expires', { date: formatWhen(h.expiresAt, view.timeZone, locale) })}
                </span>
                {h.state === 'awaiting-payment' && (
                  <Link to={`/payments/${h.invoiceId}`}>{t('packs.payInvoice')}</Link>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {view.forSale.length > 0 && (
        <>
          <h3>{t('packs.forSale')}</h3>
          <p className="rc-muted">{t('packs.explain')}</p>
          <ul className="rc-list">
            {view.forSale.map((p) => (
              <li key={p.packId} data-testid="pack-for-sale">
                <strong>{className(p, lang)}</strong>
                <span>
                  {t('packs.summary', {
                    sessions: p.sessions,
                    price: formatMoney({ cents: p.priceCents, currency: p.currency }, locale),
                  })}
                </span>
                <span className="rc-muted">{t('packs.validity', { days: p.validityDays })}</span>
                <button
                  type="button"
                  className="rc-button"
                  aria-label={t('packs.buyNamed', { name: className(p, lang) })}
                  onClick={() => void buy(p.packId)}
                >
                  {t('packs.buy')}
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {error && (
        <p role="alert" className="rc-error">
          {error}
        </p>
      )}
    </section>
  );
}
