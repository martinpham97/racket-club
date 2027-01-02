import { useCallback, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { api } from '../api';
import { formatWhen, useLang } from '../format';

/** `/me/inbox`: the student's messages, newest first, already in their language. */
interface InboxView {
  messages: Array<{
    messageId: string;
    sentAt: string;
    type: string;
    title: string;
    body: string;
    url: string | null;
  }>;
  seenAt: string | null;
  unread: number;
  timeZone: string;
}

/** Tells the nav link the student has read their inbox, so its count clears at once. */
const SEEN = 'rc:inbox-seen';

/** The nav link, with how many messages are new; checked again on each page change. */
export function InboxLink() {
  const { t } = useLang();
  const { pathname } = useLocation();
  const [unread, setUnread] = useState(0);
  const refresh = useCallback(() => {
    api<InboxView>('/me/inbox').then(
      (v) => setUnread(v.unread),
      () => setUnread(0),
    );
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch on every page change
  useEffect(refresh, [pathname]);
  useEffect(() => {
    window.addEventListener(SEEN, refresh);
    return () => window.removeEventListener(SEEN, refresh);
  }, [refresh]);
  return <Link to="/inbox">{t('nav.inbox', { count: unread })}</Link>;
}

/** Every message, so a student without push still sees them; opening it marks them read. */
export function Inbox() {
  const { t, locale } = useLang();
  const [view, setView] = useState<InboxView | 'failed' | null>(null);
  useEffect(() => {
    api<InboxView>('/me/inbox').then(
      async (v) => {
        setView(v);
        const newest = v.messages[0];
        if (v.unread > 0 && newest) {
          await api('/me/inbox/seen', {
            method: 'POST',
            body: JSON.stringify({ upTo: newest.sentAt }),
          });
          window.dispatchEvent(new Event(SEEN));
        }
      },
      () => setView('failed'),
    );
  }, []);

  if (view === null) return <p className="rc-card">{t('sessions.loading')}</p>;
  if (view === 'failed') return <p className="rc-card rc-error">{t('sessions.loadFailed')}</p>;
  const isNew = (sentAt: string) => !view.seenAt || sentAt > view.seenAt;
  return (
    <section className="rc-card" data-testid="inbox">
      <h2>{t('notifications.title')}</h2>
      {view.messages.length === 0 && <p>{t('notifications.empty')}</p>}
      <ul className="rc-list">
        {view.messages.map((m) => (
          <li key={`${m.sentAt}#${m.messageId}`} data-testid="inbox-message">
            <span className="rc-line">
              <strong>{m.title}</strong>
              {isNew(m.sentAt) && <span className="rc-badge">{t('notifications.new')}</span>}
            </span>
            <span>{m.body}</span>
            <span className="rc-muted">{formatWhen(m.sentAt, view.timeZone, locale)}</span>
            {m.url && <Link to={m.url}>{t('notifications.view')}</Link>}
          </li>
        ))}
      </ul>
    </section>
  );
}
