import { randomUUID } from 'node:crypto';
import { generateSessions, parseClassTemplate } from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import type { PackRecord } from '../booking-store';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { dynamoBookingStore } from './booking-store';
import { returnToPack } from './bookings';
import { createDb } from './client';
import { dynamoScheduleStore } from './schedule-store';

const { data } = createDb(localNames.table);
const store = dynamoBookingStore(data);
const schedule = dynamoScheduleStore(data);
const now = '2026-12-01T00:00:00.000Z';

async function withPack(overrides: Partial<PackRecord> = {}) {
  const tenantId = `test-${randomUUID()}`;
  const pack: PackRecord = {
    packId: randomUUID(),
    coachId: 'coach',
    name: { en: 'Ten pack', vi: 'Gói 10 buổi' },
    sessions: 10,
    priceCents: 20000,
    currency: 'AUD',
    validityDays: 180,
    active: true,
    createdAt: now,
    ...overrides,
  };
  await store.createPack(tenantId, pack);
  const buy = (userId: string, holdingId: string = randomUUID()) =>
    store.buyPack(tenantId, userId, {
      packId: pack.packId,
      holdingId,
      invoiceId: randomUUID(),
      referencePrefix: 'RC',
      now,
    });
  return { tenantId, pack, buy };
}

describe('class packs', () => {
  it('lists packs and changes one for later buyers only', async () => {
    const p = await withPack();
    await p.buy('linh');
    const { packId } = p.pack;
    const changed = { ...p.pack, name: { en: 'Ten pack', vi: null }, sessions: 12, active: false };
    expect(await store.updatePack(p.tenantId, changed)).toEqual({ kind: 'saved' });
    expect(await store.listPacks(p.tenantId)).toMatchObject([
      { packId, sessions: 12, active: false, name: { vi: null } },
    ]);
    expect(await store.packsOf(p.tenantId, 'linh')).toMatchObject([
      { sessionsTotal: 10, sessionsLeft: 10, name: { vi: 'Gói 10 buổi' } },
    ]);
    expect(await store.updatePack(p.tenantId, { ...changed, packId: 'nope' })).toEqual({
      kind: 'rejected',
      reason: 'not-found',
    });
    expect(await p.buy('sam')).toEqual({ kind: 'rejected', reason: 'not-on-sale' });
  });

  it('buys one pack and one invoice however often the tap is sent at once', async () => {
    const p = await withPack();
    const results = await Promise.all([1, 2, 3].map(() => p.buy('linh', 'holding-0001')));
    expect(results.map((r) => r.kind).sort()).toEqual(['bought', 'replayed', 'replayed']);
    const [mine] = await store.packsOf(p.tenantId, 'linh');
    expect(mine).toMatchObject({ expiresAt: '2027-05-30T00:00:00.000Z', sessionsLeft: 10 });
    const invoices = await store.invoicesOf(p.tenantId, 'linh');
    expect(invoices).toMatchObject([
      {
        invoiceId: mine?.invoiceId,
        totalCents: 20000,
        dueAt: '2026-12-08T00:00:00.000Z',
        lines: [{ source: { kind: 'pack', ref: 'holding-0001' } }],
      },
    ]);
    const references = results.map((r) => (r.kind === 'rejected' ? '' : r.reference));
    expect(new Set(references)).toEqual(new Set([invoices[0]?.reference]));
  });

  it('pays for a pack from credit first', async () => {
    const p = await withPack();
    await data.entities.credit
      .put({ tenantId: p.tenantId, userId: 'linh', balanceCents: 5000 })
      .go();
    await p.buy('linh');
    expect((await store.invoicesOf(p.tenantId, 'linh'))[0]).toMatchObject({
      status: 'part_paid',
      paidCents: 5000,
    });
    expect((await store.creditOf(p.tenantId, 'linh')).balanceCents).toBe(0);
  });
});

describe('booking with a pack', () => {
  /** A paid two-session pack for linh, and a class of four $25 sessions in the same tenant. */
  async function paidPack(validityDays = 30) {
    const p = await withPack({ sessions: 2, validityDays });
    const bought = await p.buy('linh', 'holding-0001');
    if (bought.kind === 'rejected') throw new Error(bought.reason);
    const { invoiceId } = bought.holding;
    await store.recordLedgerEntry(p.tenantId, 'linh', {
      invoiceId,
      entryId: 'entry-0001',
      amountCents: 20000,
      method: 'cash',
      note: null,
      recordedBy: 'coach',
      recordedAt: now,
    });
    const parsed = parseClassTemplate({
      name: { en: 'Beginners' },
      venue: 'Sports Hall',
      weekday: 1,
      startTime: '18:00',
      durationMinutes: 90,
      capacity: 5,
      price: { cents: 2500, per: 'session' },
      term: { start: '2026-12-07', end: '2026-12-28' },
    });
    if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
    const cls = newClass(parsed.value, {
      classId: randomUUID(),
      coachId: 'coach',
      currency: 'AUD',
      timeZone: 'Australia/Sydney',
      now,
    });
    await schedule.createClass(p.tenantId, cls, generateSessions(parsed.value, cls.timeZone));
    const sessions = (await schedule.getClass(p.tenantId, cls.classId))?.sessions ?? [];
    const pack = { holdingId: 'holding-0001', invoiceId };
    const book = (s: (typeof sessions)[0], at = now) =>
      store.book(p.tenantId, 'linh', [{ ...s, bookingId: randomUUID() }], at, null, pack);
    const left = async () => (await store.packsOf(p.tenantId, 'linh'))[0]?.sessionsLeft;
    return { ...p, classId: cls.classId, sessions, pack, book, left };
  }

  it('never takes more sessions than the pack has, however many bookings race', async () => {
    const p = await paidPack();
    const results = await Promise.all(p.sessions.slice(0, 3).map((s) => p.book(s)));
    expect(results.map((r) => (r.kind === 'booked' ? 'booked' : r.reason)).sort()).toEqual([
      'booked',
      'booked',
      'pack-unavailable',
    ]);
    expect(await p.left()).toBe(0);
    expect(await store.invoicesOf(p.tenantId, 'linh')).toHaveLength(1);
  });

  it('refuses a pack that is expired or not paid', async () => {
    const p = await paidPack(1);
    const [first] = p.sessions as [(typeof p.sessions)[0]];
    expect(await p.book(first, '2026-12-02T00:00:00.000Z')).toMatchObject({
      reason: 'pack-unavailable',
    });
    await store.recordLedgerEntry(p.tenantId, 'linh', {
      invoiceId: p.pack.invoiceId,
      entryId: 'refund-0001',
      amountCents: -100,
      method: 'cash',
      note: null,
      recordedBy: 'coach',
      recordedAt: now,
    });
    expect(await p.book(first)).toMatchObject({ reason: 'pack-unavailable' });
    expect(await p.left()).toBe(2);
  });

  it('gives the session back when the student or the coach cancels, once', async () => {
    const p = await paidPack();
    const [first, second] = p.sessions as [(typeof p.sessions)[0], (typeof p.sessions)[0]];
    await p.book(first);
    await p.book(second);
    expect(await p.left()).toBe(0);
    await store.cancel(p.tenantId, 'linh', p.classId, first.slot, now, () => null);
    expect(await p.left()).toBe(1);
    await schedule.cancelSession(p.tenantId, p.classId, second.slot);
    // Several settles at once all read the booking before any returns it: one return wins.
    await Promise.all(
      Array.from({ length: 6 }, () =>
        store.settleCancelledSession(p.tenantId, p.classId, second.slot, now),
      ),
    );
    await store.settleCancelledSession(p.tenantId, p.classId, second.slot, now);
    expect(await p.left()).toBe(2);
  });

  it('returns a session once when returns race from the same stale read', async () => {
    const p = await paidPack();
    const [first] = p.sessions as [(typeof p.sessions)[0]];
    await p.book(first);
    await schedule.cancelSession(p.tenantId, p.classId, first.slot);
    // What each settle read before any of them wrote: not yet returned.
    const stale = { sessionId: first.sessionId, userId: 'linh', packHoldingId: 'holding-0001' };
    await Promise.all([1, 2, 3, 4].map(() => returnToPack(data, p.tenantId, stale)));
    expect(await p.left()).toBe(2);
  });
});
