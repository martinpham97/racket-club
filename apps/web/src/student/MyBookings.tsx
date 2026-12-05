import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api } from '../api';
import { className, formatWhen, useLang } from '../format';

/** A booking as `/api/me/bookings` returns it. */
interface Booking {
  bookingId: string;
  classId: string;
  slot: string;
  startsAt: string;
  venue: string;
  timeZone: string;
  className: { en: string; vi: string | null };
  sessionCancelled: boolean;
  cancellable: boolean;
}

/** A session the student is waiting for. */
interface WaitlistEntry {
  classId: string;
  slot: string;
  place: number;
  startsAt: string;
  venue: string;
  timeZone: string;
  className: { en: string; vi: string | null };
}

interface MyBookingsView {
  upcoming: Booking[];
  past: Booking[];
  waitlist: WaitlistEntry[];
  cancelCutoffHours: number;
}

export function MyBookings() {
  const { t, lang, locale } = useLang();
  const [view, setView] = useState<MyBookingsView | 'failed' | null>(null);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await api<MyBookingsView>('/me/bookings'));
    } catch {
      setView('failed');
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function cancel(b: Booking) {
    setMessage(null);
    try {
      await api(`/bookings/${b.classId}/${encodeURIComponent(b.slot)}`, { method: 'DELETE' });
      setMessage({ text: t('bookings.cancelledMessage'), error: false });
    } catch {
      // A refusal (e.g. the cut-off passed while the page was open) shows on reload as "too late".
      setMessage({ text: t('bookings.cancelFailed'), error: true });
    }
    await load();
  }

  async function leave(w: WaitlistEntry) {
    setMessage(null);
    try {
      await api(`/waitlist/${w.classId}/${encodeURIComponent(w.slot)}`, { method: 'DELETE' });
      setMessage({ text: t('sessions.waitlistLeft'), error: false });
    } catch {
      setMessage({ text: t('bookings.cancelFailed'), error: true });
    }
    await load();
  }

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;

  return (
    <section className="rc-card" data-testid="my-bookings">
      <h2>{t('bookings.title')}</h2>
      {message && (
        <p className={message.error ? 'rc-error' : 'rc-success'} role="status">
          {message.text}
        </p>
      )}
      {view.upcoming.length === 0 && view.past.length === 0 && view.waitlist.length === 0 && (
        <p>
          {t('bookings.empty')} <Link to="/sessions">{t('bookings.findSessions')}</Link>
        </p>
      )}
      {view.upcoming.length > 0 && (
        <>
          <h3>{t('bookings.upcoming')}</h3>
          <ul className="rc-list">
            {view.upcoming.map((b) => (
              <BookingRow
                key={b.bookingId}
                booking={b}
                cutoffHours={view.cancelCutoffHours}
                onCancel={() => void cancel(b)}
              />
            ))}
          </ul>
        </>
      )}
      {view.waitlist.length > 0 && (
        <>
          <h3>{t('bookings.waitlist')}</h3>
          <ul className="rc-list">
            {view.waitlist.map((w) => (
              <li key={`${w.classId}_${w.slot}`} data-testid="waitlist-entry">
                <span>{formatWhen(w.startsAt, w.timeZone, locale)}</span>
                <strong>{className({ name: w.className }, lang)}</strong>
                <span className="rc-muted">{w.venue}</span>
                <span className="rc-row">
                  <span className="rc-muted">
                    {t('sessions.waitlistPosition', { position: w.place })}
                  </span>
                  <button
                    type="button"
                    className="rc-button rc-button-secondary"
                    onClick={() => void leave(w)}
                  >
                    {t('sessions.leaveWaitlist')}
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
      {view.past.length > 0 && (
        <>
          <h3>{t('bookings.past')}</h3>
          <ul className="rc-list">
            {view.past.map((b) => (
              <BookingRow key={b.bookingId} booking={b} cutoffHours={view.cancelCutoffHours} past />
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function BookingRow({
  booking: b,
  cutoffHours,
  past = false,
  onCancel,
}: {
  booking: Booking;
  cutoffHours: number;
  past?: boolean;
  onCancel?: () => void;
}) {
  const { t, lang, locale } = useLang();
  const [confirming, setConfirming] = useState(false);
  return (
    <li data-testid="booking" className={b.sessionCancelled ? 'rc-cancelled' : undefined}>
      <span>{formatWhen(b.startsAt, b.timeZone, locale)}</span>
      <strong>{className({ name: b.className }, lang)}</strong>
      <span className="rc-muted">{b.venue}</span>
      {b.sessionCancelled && <span className="rc-badge">{t('bookings.cancelledByCoach')}</span>}
      {!past && !b.sessionCancelled && b.cancellable && (
        <span className="rc-actions">
          {confirming ? (
            <>
              <button type="button" className="rc-button" onClick={onCancel}>
                {t('bookings.confirmCancel')}
              </button>
              <button
                type="button"
                className="rc-button rc-button-secondary"
                onClick={() => setConfirming(false)}
              >
                {t('bookings.keep')}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="rc-button rc-button-secondary"
              onClick={() => setConfirming(true)}
            >
              {t('sessions.cancel')}
            </button>
          )}
        </span>
      )}
      {!past && !b.sessionCancelled && !b.cancellable && (
        <span className="rc-muted">{t('bookings.tooLate', { hours: cutoffHours })}</span>
      )}
    </li>
  );
}
