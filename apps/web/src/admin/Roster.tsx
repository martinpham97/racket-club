import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api } from '../api';
import { className, formatWhen, useLang } from '../format';
import {
  flushTicks,
  onOutboxChange,
  pendingTicks,
  type QueuedTick,
  queueTick,
  type SendTicks,
} from './attendance-outbox';

/** A session's roster as `/roster` returns it. */
interface RosterView {
  session: {
    classId: string;
    slot: string;
    startsAt: string;
    venue: string;
    cancelled: boolean;
    className: { en: string; vi: string | null };
    timeZone: string;
  };
  students: Array<{ userId: string; name: string; attended: boolean | null }>;
}

const sessionPath = (classId: string, slot: string) =>
  `/admin/classes/${classId}/sessions/${encodeURIComponent(slot)}`;
const cacheKey = (classId: string, slot: string) => `rc.roster.${classId}.${slot}`;

const send: SendTicks = (classId, slot, ticks) =>
  api(`${sessionPath(classId, slot)}/attendance`, {
    method: 'POST',
    body: JSON.stringify({
      ticks: ticks.map(({ userId, attended, at }) => ({ userId, attended, at })),
    }),
  });

/** Ticks still on this phone, and a re-render whenever that changes. */
function usePendingTicks() {
  const [pending, setPending] = useState<QueuedTick[]>(pendingTicks);
  useEffect(() => onOutboxChange(() => setPending(pendingTicks())), []);
  return pending;
}

/**
 * Tick who came, on a phone at the court. Ticks go to the outbox first and are sent from there,
 * now or when the phone is back online, so poor reception never loses one.
 */
export function Roster() {
  const { t, lang, locale } = useLang();
  const { classId = '', slot = '' } = useParams();
  const [view, setView] = useState<RosterView | 'failed' | null>(null);
  const [fromCache, setFromCache] = useState(false);
  const pending = usePendingTicks();

  const load = useCallback(async () => {
    try {
      const fresh = await api<RosterView>(`${sessionPath(classId, slot)}/roster`);
      localStorage.setItem(cacheKey(classId, slot), JSON.stringify(fresh));
      setView(fresh);
      setFromCache(false);
    } catch {
      // No reception: the copy saved when the roster last loaded is good enough to tick from.
      const saved = localStorage.getItem(cacheKey(classId, slot));
      setView(saved ? (JSON.parse(saved) as RosterView) : 'failed');
      setFromCache(saved !== null);
    }
  }, [classId, slot]);

  useEffect(() => {
    void load();
    void flushTicks(send);
    const online = () => void flushTicks(send).then(load);
    window.addEventListener('online', online);
    // Weak reception fails requests while the phone still counts as online: keep trying.
    const retry = setInterval(() => {
      if (pendingTicks().length) void flushTicks(send);
    }, 15_000);
    return () => {
      window.removeEventListener('online', online);
      clearInterval(retry);
    };
  }, [load]);

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;

  const mine = pending.filter((p) => p.classId === classId && p.slot === slot);
  const attended = (userId: string, saved: boolean | null) =>
    mine.find((p) => p.userId === userId)?.attended ?? saved ?? false;
  const present = view.students.filter((s) => attended(s.userId, s.attended)).length;

  function tick(userId: string, value: boolean) {
    queueTick({ classId, slot, userId, attended: value, at: new Date().toISOString() });
    // Also into the roster itself (and its offline copy), so the tick stays once it is sent.
    if (view === null || view === 'failed') return;
    const next = {
      ...view,
      students: view.students.map((s) => (s.userId === userId ? { ...s, attended: value } : s)),
    };
    localStorage.setItem(cacheKey(classId, slot), JSON.stringify(next));
    setView(next);
    if (navigator.onLine) void flushTicks(send);
  }

  const { session } = view;
  return (
    <section className="rc-card" data-testid="roster">
      <Link to={`/admin/schedule/${classId}`}>{t('schedule.roster.backToClass')}</Link>
      <h2>{className({ name: session.className }, lang)}</h2>
      <p>
        {formatWhen(session.startsAt, session.timeZone, locale)}
        <span className="rc-muted"> · {session.venue}</span>
      </p>
      {fromCache && <p className="rc-notice">{t('schedule.roster.offlineCopy')}</p>}
      {session.cancelled && <p className="rc-notice">{t('schedule.roster.cancelled')}</p>}
      <p role="status" className={mine.length ? 'rc-notice' : 'rc-muted'}>
        {mine.length
          ? t('schedule.roster.waiting', { count: mine.length })
          : t('schedule.roster.synced')}
      </p>
      {view.students.length === 0 ? (
        <p>{t('schedule.roster.empty')}</p>
      ) : (
        <>
          <p>
            <strong>
              {t('schedule.roster.present', { present, total: view.students.length })}
            </strong>
          </p>
          <ul className="rc-list">
            {view.students.map((s) => (
              <li key={s.userId} data-testid="roster-student" className="rc-line">
                <label className="rc-tick">
                  <input
                    type="checkbox"
                    checked={attended(s.userId, s.attended)}
                    disabled={session.cancelled}
                    onChange={(e) => tick(s.userId, e.target.checked)}
                  />
                  <span>{s.name}</span>
                </label>
                {/* Kept apart from the tick, so a thumb on the name never opens payments. */}
                <Link
                  to={`/admin/students/${s.userId}/payments`}
                  aria-label={`${t('payments.admin.open')}: ${s.name}`}
                >
                  {t('payments.admin.open')}
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
