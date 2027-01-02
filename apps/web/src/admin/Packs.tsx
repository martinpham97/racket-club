import { formatMoney, formatMoneyInput, parseMoneyInput } from '@racket-club/core';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { useLang } from '../format';

/** A pack as `/admin/packs` returns it. */
interface PackView {
  packId: string;
  name: { en: string; vi: string | null };
  sessions: number;
  priceCents: number;
  currency: string;
  validityDays: number;
  active: boolean;
}

/** The coach's class packs: each one editable, and a form for a new one. */
export function Packs() {
  const { t } = useLang();
  const [packs, setPacks] = useState<PackView[] | 'failed' | null>(null);
  const load = useCallback(async () => {
    try {
      setPacks(await api<PackView[]>('/admin/packs'));
    } catch {
      setPacks('failed');
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (packs === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (packs === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;
  return (
    <section className="rc-stack" data-testid="packs-admin">
      <header className="rc-card">
        <h2>{t('packs.title')}</h2>
        <p className="rc-muted">{t('packs.explain')}</p>
        {packs.length === 0 && <p>{t('packs.admin.empty')}</p>}
      </header>
      {packs.map((p) => (
        <article key={p.packId} className="rc-card" data-testid="pack-admin">
          <h3>{p.name.en}</h3>
          <p className="rc-muted">{t('packs.admin.changesNote')}</p>
          <PackForm pack={p} onSaved={load} />
        </article>
      ))}
      <article className="rc-card">
        <h3>{t('packs.admin.new')}</h3>
        <PackForm onSaved={load} />
      </article>
    </section>
  );
}

function PackForm({ pack, onSaved }: { pack?: PackView; onSaved: () => Promise<void> }) {
  const { t, locale } = useLang();
  const [nameEn, setNameEn] = useState(pack?.name.en ?? '');
  const [nameVi, setNameVi] = useState(pack?.name.vi ?? '');
  const [sessions, setSessions] = useState(String(pack?.sessions ?? 10));
  const [price, setPrice] = useState(pack ? formatMoneyInput(pack.priceCents) : '');
  const [days, setDays] = useState(String(pack?.validityDays ?? 180));
  const [active, setActive] = useState(pack?.active ?? true);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  async function save(e: FormEvent) {
    e.preventDefault();
    const body = {
      name: { en: nameEn, vi: nameVi || null },
      sessions: Number(sessions),
      priceCents: parseMoneyInput(price) ?? 0,
      validityDays: Number(days),
      active,
    };
    try {
      await api(pack ? `/admin/packs/${pack.packId}` : '/admin/packs', {
        method: pack ? 'PUT' : 'POST',
        body: JSON.stringify(body),
      });
      setMessage({ text: t('packs.admin.saved'), error: false });
      if (!pack) {
        setNameEn('');
        setNameVi('');
        setPrice('');
      }
      await onSaved();
    } catch (err) {
      const invalid = err instanceof ApiError && err.body.error === 'invalid';
      setMessage({ text: t(invalid ? 'packs.admin.invalid' : 'packs.failed'), error: true });
    }
  }

  return (
    <form className="rc-stack" onSubmit={(e) => void save(e)}>
      <label className="rc-field">
        <span>{t('packs.admin.nameEn')}</span>
        <input value={nameEn} maxLength={60} onChange={(e) => setNameEn(e.target.value)} />
      </label>
      <label className="rc-field">
        <span>{t('packs.admin.nameVi')}</span>
        <input value={nameVi} maxLength={60} onChange={(e) => setNameVi(e.target.value)} />
      </label>
      <label className="rc-field">
        <span>{t('packs.admin.sessions')}</span>
        <input
          type="number"
          min={1}
          max={100}
          value={sessions}
          onChange={(e) => setSessions(e.target.value)}
        />
      </label>
      <label className="rc-field">
        <span>{t('packs.admin.price')}</span>
        <input inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
      </label>
      <label className="rc-field">
        <span>{t('packs.admin.validityDays')}</span>
        <input
          type="number"
          min={1}
          max={730}
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
      </label>
      <label className="rc-check">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
        <span>{t('packs.admin.onSale')}</span>
      </label>
      {pack && (
        <p className="rc-muted">
          {t('packs.summary', {
            sessions: pack.sessions,
            price: formatMoney({ cents: pack.priceCents, currency: pack.currency }, locale),
          })}
        </p>
      )}
      <button type="submit" className="rc-button">
        {t(pack ? 'packs.admin.save' : 'packs.admin.create')}
      </button>
      {message && (
        <span role="status" className={message.error ? 'rc-error' : 'rc-success'}>
          {message.text}
        </span>
      )}
    </form>
  );
}
