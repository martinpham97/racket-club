import { formatMoney } from '@racket-club/core';
import { useCallback, useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { className, formatWhen, useLang } from '../format';

/** A session as `/api/sessions` returns it. */
interface SessionCard {
  classId: string;
  slot: string;
  startsAt: string;
  venue: string;
  timeZone: string;
  className: { en: string; vi: string | null };
  price: { cents: number; currency: string; per: 'session' | 'term' };
  spotsLeft: number;
  cancelled: boolean;
  open: boolean;
  bookedByMe: boolean;
  /** The student's place on the waitlist (1 is next), or null. */
  waitlistPlace: number | null;
}

const ERRORS: Record<string, string> = {
  full: 'sessions.errors.full',
  'already-booked': 'sessions.errors.alreadyBooked',
  closed: 'sessions.errors.closed',
  cancelled: 'sessions.errors.cancelled',
  'nothing-to-book': 'sessions.errors.nothingToBook',
  'awaiting-approval': 'sessions.errors.awaitingApproval',
  'not-full': 'sessions.errors.notFull',
  'already-waiting': 'sessions.errors.alreadyWaiting',
};

/** Upcoming sessions to book one at a time, and each class's whole term at once. */
export function Sessions({ awaitingApproval }: { awaitingApproval: boolean }) {
  const { t, lang, locale } = useLang();
  const [sessions, setSessions] = useState<SessionCard[] | 'failed' | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setSessions(await api<SessionCard[]>('/sessions'));
    } catch {
      setSessions('failed');
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function run(request: () => Promise<string>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ text: await request(), error: false });
    } catch (err) {
      setMessage({ text: refusal(err), error: true });
    } finally {
      setBusy(false);
      await load();
    }
  }

  /** Why the API said no, in the reader's words. */
  function refusal(err: unknown) {
    if (!(err instanceof ApiError)) return t('sessions.errors.failed');
    const { error, slot } = err.body as { error?: string; slot?: string };
    const card = Array.isArray(sessions) ? sessions.find((s) => s.slot === slot) : undefined;
    if (error === 'full' && card) {
      return t('sessions.errors.fullTerm', {
        when: formatWhen(card.startsAt, card.timeZone, locale),
      });
    }
    return t(ERRORS[error ?? ''] ?? 'sessions.errors.failed');
  }

  const book = (s: SessionCard) =>
    run(async () => {
      const done = await api<{ pack: string | null }>('/bookings', {
        method: 'POST',
        body: where(s),
      });
      return t(done.pack ? 'sessions.bookedWithPackMessage' : 'sessions.bookedMessage');
    });
  const where = (s: SessionCard) => JSON.stringify({ classId: s.classId, slot: s.slot });
  const joinWaitlist = (s: SessionCard) =>
    run(async () => {
      await api('/waitlist', { method: 'POST', body: where(s) });
      return t('sessions.waitlistJoined');
    });
  const leaveWaitlist = (s: SessionCard) =>
    run(async () => {
      await api(`/waitlist/${s.classId}/${encodeURIComponent(s.slot)}`, { method: 'DELETE' });
      return t('sessions.waitlistLeft');
    });
  const bookTerm = (classId: string) =>
    run(async () => {
      const done = await api<{ bookings: unknown[] }>('/bookings/term', {
        method: 'POST',
        body: JSON.stringify({ classId }),
      });
      return t('sessions.termBookedMessage', { count: done.bookings.length });
    });

  if (sessions === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (sessions === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;
  const classes = [...new Map(sessions.map((s) => [s.classId, s])).values()];

  return (
    <>
      <section className="rc-card" data-testid="sessions-list">
        <h2>{t('sessions.title')}</h2>
        {awaitingApproval && <p className="rc-notice">{t('sessions.awaitingApproval')}</p>}
        {message && (
          <p className={message.error ? 'rc-error' : 'rc-success'} role="status">
            {message.text}
          </p>
        )}
        {sessions.length === 0 && <p>{t('sessions.empty')}</p>}
        <ul className="rc-list">
          {sessions.map((s) => (
            <li key={`${s.classId}_${s.slot}`} data-testid="session-card">
              <strong>{className({ name: s.className }, lang)}</strong>
              <span>{formatWhen(s.startsAt, s.timeZone, locale)}</span>
              <span className="rc-muted">
                {s.venue} ·{' '}
                {t(s.price.per === 'term' ? 'sessions.perTerm' : 'sessions.perSession', {
                  price: formatMoney(s.price, locale),
                })}
              </span>
              <span className="rc-row">
                {s.bookedByMe ? (
                  <span className="rc-badge">{t('sessions.booked')}</span>
                ) : s.cancelled ? (
                  <span className="rc-badge">{t('sessions.cancelledBadge')}</span>
                ) : !s.open ? (
                  <span className="rc-badge">{t('sessions.closed')}</span>
                ) : s.waitlistPlace !== null ? (
                  <>
                    <span className="rc-muted">
                      {t('sessions.waitlistPosition', { position: s.waitlistPlace })}
                    </span>
                    <button
                      type="button"
                      className="rc-button rc-button-secondary"
                      disabled={busy}
                      onClick={() => void leaveWaitlist(s)}
                    >
                      {t('sessions.leaveWaitlist')}
                    </button>
                  </>
                ) : s.spotsLeft === 0 ? (
                  <>
                    <span className="rc-badge">{t('sessions.spotsLeft', { count: 0 })}</span>
                    <button
                      type="button"
                      className="rc-button rc-button-secondary"
                      disabled={busy || awaitingApproval}
                      onClick={() => void joinWaitlist(s)}
                    >
                      {t('sessions.joinWaitlist')}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="rc-muted">
                      {t('sessions.spotsLeft', { count: s.spotsLeft })}
                    </span>
                    <button
                      type="button"
                      className="rc-button"
                      disabled={busy || awaitingApproval}
                      onClick={() => void book(s)}
                    >
                      {t('sessions.book')}
                    </button>
                  </>
                )}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {classes.length > 0 && (
        <section className="rc-card" data-testid="term-booking">
          <h2>{t('sessions.termTitle')}</h2>
          <p className="rc-muted">{t('sessions.termHint')}</p>
          <ul className="rc-list">
            {classes.map((c) => (
              <li key={c.classId}>
                <strong>{className({ name: c.className }, lang)}</strong>
                <span className="rc-actions">
                  <button
                    type="button"
                    className="rc-button rc-button-secondary"
                    disabled={busy || awaitingApproval}
                    onClick={() => void bookTerm(c.classId)}
                  >
                    {t('sessions.bookTerm')}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
