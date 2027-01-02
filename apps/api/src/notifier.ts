/**
 * Every message a student gets, from core or a plugin, goes through here: it is written in the
 * student's language (ICU, from the translation catalogs) and kept in their inbox. Web Push
 * fans out from the same place (task 1.10, part 2).
 */
import { type DomainEvent, formatMoney, resolveBranding } from '@racket-club/core';
import { coreMessages, type Locale, renderKey } from '@racket-club/i18n';
import type { Logger, OutboundMessage } from '@racket-club/plugin-sdk';
import type { BookingStore } from './booking-store';
import type { InboxStore } from './inbox-store';
import type { ScheduleStore } from './schedule-store';
import type { SettingsStore } from './settings-store';
import type { UserProfile, UserStore } from './users';

export interface NotifierDeps {
  users: UserStore;
  inbox: InboxStore;
  schedule: ScheduleStore;
  bookings: BookingStore;
  settings: SettingsStore;
  env: Record<string, string | undefined>;
  log: Logger;
}

/** Where a message's keys are looked up: core's catalog, or a plugin's own. */
export type Catalog = (locale: Locale) => Promise<Record<string, unknown>>;

const coreCatalog: Catalog = async (locale) => coreMessages[locale];

/** The Intl locale for dates and money in a language (as the web app formats them). */
const intlLocale = (locale: Locale) => (locale === 'vi' ? 'vi-VN' : 'en-AU');

/**
 * Deliver `message` to the student's inbox, in their language. `messageId` and `sentAt` come
 * from the event that caused it, so a retried event delivers it once.
 */
export async function deliver(
  deps: Pick<NotifierDeps, 'users' | 'inbox' | 'log'>,
  tenantId: string,
  userId: string,
  message: OutboundMessage & { messageId: string; sentAt: string },
  catalog: Catalog,
): Promise<'delivered' | 'exists' | 'no-user'> {
  const [user] = await deps.users.getMany(tenantId, [userId]);
  if (!user) {
    deps.log.warn('notification for an unknown user', { userId, type: message.type });
    return 'no-user';
  }
  return deliverTo(deps, tenantId, user, message, catalog);
}

async function deliverTo(
  deps: Pick<NotifierDeps, 'inbox' | 'log'>,
  tenantId: string,
  user: UserProfile,
  message: OutboundMessage & { messageId: string; sentAt: string },
  catalog: Catalog,
) {
  const texts = await catalog(user.locale);
  const render = (text: OutboundMessage['title']) => {
    if (typeof text === 'string') return text;
    if ('key' in text) {
      const found = renderKey(texts, text.key, text.values ?? {}, user.locale);
      if (found !== null) return found;
      // A missing translation shouldn't lose the message; the key at least says what it was.
      deps.log.error('notification text missing', { key: text.key, locale: user.locale });
      return text.key;
    }
    return text[user.locale];
  };
  return deps.inbox.deliver(tenantId, user.userId, {
    messageId: message.messageId,
    sentAt: message.sentAt,
    type: message.type,
    title: render(message.title),
    body: render(message.body),
    url: message.url ?? null,
  });
}

const key = (name: string, values: Record<string, string | number>) => ({
  title: { key: `notifications.message.${name}.title` },
  body: { key: `notifications.message.${name}.body`, values },
});

/**
 * Tell the student about a core event they didn't cause themselves: the coach cancelled, moved
 * or re-sited their session, a waitlist seat came to them, or their invoice was paid. Their own
 * bookings and cancellations need no message: the screen they did it on already says so.
 */
export async function notifyCoreEvent(event: DomainEvent, deps: NotifierDeps): Promise<void> {
  const userId = (event.payload as { userId?: unknown }).userId;
  if (typeof userId !== 'string') return;
  const [user] = await deps.users.getMany(event.tenantId, [userId]);
  if (!user) return;
  const message = await coreMessageFor(event, user, deps);
  if (!message) return;
  await deliverTo(
    deps,
    event.tenantId,
    user,
    { ...message, messageId: `${event.id}/core`, sentAt: event.occurredAt },
    coreCatalog,
  );
}

async function coreMessageFor(
  event: DomainEvent,
  user: UserProfile,
  deps: NotifierDeps,
): Promise<OutboundMessage | null> {
  const p = event.payload as Record<string, string | number>;
  const locale = user.locale;
  const { timezone } = resolveBranding(await deps.settings.getBranding(event.tenantId), deps.env);
  const when = (iso: string) =>
    new Intl.DateTimeFormat(intlLocale(locale), {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timezone,
    }).format(new Date(iso));

  if (event.name === 'payment.marked_paid') {
    const invoice = (await deps.bookings.invoicesOf(event.tenantId, user.userId)).find(
      (i) => i.invoiceId === p.invoiceId,
    );
    if (!invoice) return null;
    const amount = formatMoney(
      { cents: Number(p.amountCents), currency: invoice.currency },
      intlLocale(locale),
    );
    return {
      type: 'payment.received',
      ...key('paymentReceived', { amount, reference: invoice.reference }),
      url: `/payments/${invoice.invoiceId}`,
    };
  }

  const names: Record<string, string> = {
    'session.cancelled': 'sessionCancelled',
    'session.moved': 'sessionMoved',
    'session.venue_changed': 'venueChanged',
    'booking.promoted': 'promoted',
  };
  const name = names[event.name];
  if (!name) return null;
  const sessionId = String(p.sessionId);
  // A session id is `<classId>_<slot>`; class ids are UUIDs, so the last `_` splits them.
  const classId = sessionId.slice(0, sessionId.lastIndexOf('_'));
  const found = await deps.schedule.getClass(event.tenantId, classId);
  const session = found?.sessions.find((s) => s.sessionId === sessionId);
  if (!found || !session) return null;
  const className = (locale === 'vi' && found.class.name.vi) || found.class.name.en;
  const values: Record<string, string> = { className, when: when(session.startsAt) };
  if (event.name === 'session.moved') {
    values.from = when(String(p.from));
    values.to = when(String(p.to));
  }
  if (event.name === 'session.venue_changed') values.venue = String(p.to);
  return { type: event.name, ...key(name, values), url: '/bookings' };
}
