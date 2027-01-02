import {
  bookingInvoice,
  type DomainEvent,
  generateSessions,
  type InvoiceClass,
  parseClassTemplate,
} from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import { memoryInboxStore } from './inbox-store';
import { deliver, type NotifierDeps, notifyCoreEvent } from './notifier';
import { memoryScheduleStore, newClass } from './schedule-store';
import { memorySettingsStore } from './settings-store';
import { memoryUserStore } from './users';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

async function setup() {
  const store = memoryScheduleStore();
  const deps: NotifierDeps = {
    users: memoryUserStore(),
    inbox: memoryInboxStore(),
    schedule: store,
    bookings: store,
    settings: memorySettingsStore(),
    env: {},
    log: quiet,
  };
  const now = '2026-12-01T00:00:00.000Z';
  for (const [userId, locale] of [
    ['linh', 'vi'],
    ['sam', 'en'],
  ] as const) {
    await deps.users.ensure(
      'default',
      { userId, email: `${userId}@example.com`, name: userId, roles: ['student'], locale },
      now,
    );
  }
  const parsed = parseClassTemplate({
    name: { en: 'Beginners', vi: 'Người mới' },
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity: 10,
    price: { cents: 2500, per: 'session' },
    term: { start: '2027-03-22', end: '2027-04-12' },
  });
  if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
  const cls = newClass(parsed.value, {
    classId: '0b9a4c2e-1111-4222-8333-444455556666',
    coachId: 'coach',
    currency: 'AUD',
    timeZone: 'Australia/Sydney',
    now,
  });
  await store.createClass('default', cls, generateSessions(parsed.value, cls.timeZone));
  const session = (await store.getClass('default', cls.classId))?.sessions[0];
  if (!session) throw new Error('no session');
  const event = (name: string, userId: string, extra: object = {}): DomainEvent => ({
    id: `evt-${name}-${userId}`,
    name,
    tenantId: 'default',
    occurredAt: '2026-12-02T00:00:00.000Z',
    payload: { sessionId: session.sessionId, bookingId: 'b1', userId, ...extra },
  });
  const inboxOf = async (userId: string) => (await deps.inbox.inboxOf('default', userId)).messages;
  const bookWithInvoice = async (userId: string) => {
    const inv = bookingInvoice(cls as InvoiceClass, [session], 'single');
    await store.book('default', userId, [{ ...session, bookingId: `b-${userId}` }], now, {
      invoiceId: `inv-${userId}`,
      coachId: 'coach',
      referencePrefix: 'RC',
      currency: 'AUD',
      lines: inv.lines,
      totalCents: inv.total.cents,
      dueAt: inv.dueAt,
    });
    const [invoice] = await store.invoicesOf('default', userId);
    if (!invoice) throw new Error('no invoice');
    return invoice;
  };
  return { deps, session, event, inboxOf, bookWithInvoice };
}

describe('notifier', () => {
  it('tells a Vietnamese-speaking student in Vietnamese when the coach cancels, once', async () => {
    const t = await setup();
    const cancelled = t.event('session.cancelled', 'linh');
    await notifyCoreEvent(cancelled, t.deps);
    await notifyCoreEvent(cancelled, t.deps); // a redelivered event

    const messages = await t.inboxOf('linh');
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      messageId: 'evt-session.cancelled-linh/core',
      sentAt: '2026-12-02T00:00:00.000Z',
      type: 'session.cancelled',
      title: 'Buổi tập bị hủy',
      url: '/bookings',
    });
    expect(messages[0]?.body).toMatch(/^Người mới vào .*18:00.* đã bị hủy\.$/);
  });

  it('says where a session moved from and to, in the coach timezone', async () => {
    const t = await setup();
    const to = new Date(Date.parse(t.session.startsAt) + 3600_000).toISOString();
    await notifyCoreEvent(
      t.event('session.moved', 'sam', { from: t.session.startsAt, to }),
      t.deps,
    );
    const [moved] = await t.inboxOf('sam');
    expect(moved?.title).toBe('Session moved');
    expect(moved?.body).toMatch(/^Beginners has moved from .*6:00.*pm to .*7:00.*pm\.$/);
  });

  it('thanks the student when their invoice is paid, linking to it', async () => {
    const t = await setup();
    const invoice = await t.bookWithInvoice('sam');
    await notifyCoreEvent(
      {
        id: `${invoice.invoiceId}#paid`,
        name: 'payment.marked_paid',
        tenantId: 'default',
        occurredAt: '2026-12-03T00:00:00.000Z',
        payload: { invoiceId: invoice.invoiceId, userId: 'sam', amountCents: 2500, onTime: true },
      },
      t.deps,
    );
    expect((await t.inboxOf('sam'))[0]).toMatchObject({
      type: 'payment.received',
      title: 'Payment received',
      body: `$25.00 received for invoice ${invoice.reference}. Thank you!`,
      url: `/payments/${invoice.invoiceId}`,
    });
  });

  it("sends nothing for what the student did themselves, or about someone it doesn't know", async () => {
    const t = await setup();
    await notifyCoreEvent(t.event('booking.created', 'sam'), t.deps);
    await notifyCoreEvent(t.event('booking.cancelled', 'sam'), t.deps);
    await notifyCoreEvent(t.event('session.cancelled', 'nobody'), t.deps);
    expect(await t.inboxOf('sam')).toEqual([]);
    expect(await t.inboxOf('nobody')).toEqual([]);
  });

  it("fills a plugin's message from its own translations, in the student's language", async () => {
    const t = await setup();
    const catalog = async (locale: 'en' | 'vi') =>
      locale === 'vi'
        ? { levelUp: { title: 'Cấp {level}!' } }
        : { levelUp: { title: 'Level {level}!' } };
    const errors: string[] = [];
    const message = {
      messageId: 'evt-1/gamification/notify-1',
      sentAt: '2026-12-02T00:00:00.000Z',
      type: 'gamification.level_up',
      title: { key: 'levelUp.title', values: { level: 3 } },
      body: { key: 'levelUp.missing' },
    };
    const deps = { ...t.deps, log: { ...quiet, error: (m: string) => errors.push(m) } };

    expect(await deliver(deps, 'default', 'linh', message, catalog)).toBe('delivered');
    expect(await deliver(deps, 'default', 'linh', message, catalog)).toBe('exists');
    expect(await deliver(deps, 'default', 'nobody', message, catalog)).toBe('no-user');
    // A missing translation keeps the message (and is logged) rather than losing it.
    expect((await t.inboxOf('linh'))[0]).toMatchObject({
      title: 'Cấp 3!',
      body: 'levelUp.missing',
      url: null,
    });
    expect(new Set(errors)).toEqual(new Set(['notification text missing']));
  });
});
