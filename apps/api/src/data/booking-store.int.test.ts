import { randomUUID } from 'node:crypto';
import { defaultBookingRules, generateSessions, parseClassTemplate } from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { dynamoBookingStore } from './booking-store';
import { createDb } from './client';
import { dynamoScheduleStore } from './schedule-store';
import { dynamoSettingsStore } from './settings-store';
import { dynamoUserStore } from './user-store';

const { data } = createDb(localNames.table);
const schedule = dynamoScheduleStore(data);
const bookings = dynamoBookingStore(data);
const now = '2026-12-01T00:00:00.000Z';

/** Mondays 6 pm Sydney, 7 to 28 December 2026: four sessions. */
async function classWith(capacity: number, tenantId = `test-${randomUUID()}`) {
  const parsed = parseClassTemplate({
    name: { en: 'Beginners' },
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity,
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
  const sessions = generateSessions(parsed.value, cls.timeZone);
  await schedule.createClass(tenantId, cls, sessions);
  const seats = sessions.map((s) => ({
    classId: cls.classId,
    slot: s.slot,
    startsAt: s.startsAt,
    venue: cls.venue,
    bookingId: randomUUID(),
  }));
  const counts = async () =>
    ((await schedule.getClass(tenantId, cls.classId))?.sessions ?? []).map((s) => s.booked);
  return { tenantId, classId: cls.classId, seats, counts };
}

describe('dynamoBookingStore', () => {
  it('books a whole term, or nothing when one session is full', async () => {
    const c = await classWith(1);
    const [, second] = c.seats;
    if (!second) throw new Error('no sessions');
    expect((await bookings.book(c.tenantId, 'sam', [second], now, null)).kind).toBe('booked');

    expect(await bookings.book(c.tenantId, 'linh', c.seats, now, null)).toEqual({
      kind: 'rejected',
      reason: 'full',
      classId: c.classId,
      slot: second.slot,
    });
    expect(await bookings.bookingsOf(c.tenantId, 'linh')).toEqual([]);
    expect(await c.counts()).toEqual([0, 1, 0, 0]);

    const others = c.seats.filter((s) => s !== second);
    expect(await bookings.book(c.tenantId, 'linh', others, now, null)).toMatchObject({
      kind: 'booked',
    });
    expect(await c.counts()).toEqual([1, 1, 1, 1]);
    expect(
      (await bookings.bookingsOf(c.tenantId, 'linh')).map((b) => [b.startsAt, b.venue]),
    ).toEqual(others.map((s) => [s.startsAt, 'Sports Hall']));
  });

  it('refuses a seat the student already holds, booking nothing else', async () => {
    const c = await classWith(5);
    const [first, second] = c.seats;
    if (!first || !second) throw new Error('no sessions');
    await bookings.book(c.tenantId, 'linh', [first], now, null);
    expect(
      await bookings.book(
        c.tenantId,
        'linh',
        [second, { ...first, bookingId: randomUUID() }],
        now,
        null,
      ),
    ).toMatchObject({ kind: 'rejected', reason: 'already-booked', slot: first.slot });
    expect(await c.counts()).toEqual([1, 0, 0, 0]);
  });

  it('gives a seat back once, however often the student taps cancel', async () => {
    const c = await classWith(5);
    const [first] = c.seats;
    if (!first) throw new Error('no sessions');
    await bookings.book(c.tenantId, 'linh', [first], now, null);
    await bookings.book(c.tenantId, 'sam', [{ ...first, bookingId: randomUUID() }], now, null);

    const taps = await Promise.all(
      [1, 2, 3].map(() =>
        bookings.cancel(c.tenantId, 'linh', c.classId, first.slot, now, () => null),
      ),
    );
    expect(taps.filter((r) => r.kind === 'cancelled')).toHaveLength(1);
    expect(taps.filter((r) => r.kind === 'rejected')).toEqual([
      { kind: 'rejected', reason: 'not-booked' },
      { kind: 'rejected', reason: 'not-booked' },
    ]);
    expect(await c.counts()).toEqual([1, 0, 0, 0]);
    expect((await bookings.bookingsOf(c.tenantId, 'sam')).length).toBe(1);
  });

  it('keeps a booking in a session the coach cancelled', async () => {
    const c = await classWith(5);
    const [first] = c.seats;
    if (!first) throw new Error('no sessions');
    await bookings.book(c.tenantId, 'linh', [first], now, null);
    await schedule.cancelSession(c.tenantId, c.classId, first.slot);
    expect(
      await bookings.cancel(c.tenantId, 'linh', c.classId, first.slot, now, () => null),
    ).toEqual({
      kind: 'rejected',
      reason: 'session-cancelled',
    });
    expect(await bookings.bookingsOf(c.tenantId, 'linh')).toMatchObject([
      { slot: first.slot, sessionCancelled: true },
    ]);
  });

  it('lists sessions of every class in a time range, in start order', async () => {
    const tenantId = `test-${randomUUID()}`;
    const a = await classWith(5, tenantId);
    const b = await classWith(5, tenantId);
    const found = await bookings.sessionsBetween(
      tenantId,
      '2026-12-14T00:00:00.000Z',
      '2026-12-21T07:00:00.000Z',
    );
    // 14 December from both classes; 21 December at 07:00Z is the end, so not included.
    expect(found.map((s) => s.classId).sort()).toEqual([a.classId, b.classId].sort());
    expect(new Set(found.map((s) => s.startsAt))).toEqual(new Set(['2026-12-14T07:00:00.000Z']));
  });
});

describe('approval and booking rules', () => {
  it('approves a student once and stores the coach rules', async () => {
    const tenantId = `test-${randomUUID()}`;
    const users = dynamoUserStore(data);
    const created = await users.ensure(
      tenantId,
      { userId: 'linh', email: 'l@example.com', name: 'Linh', roles: ['student'], locale: 'vi' },
      now,
    );
    expect(created).toMatchObject({ createdAt: now, approvedAt: null });
    expect(await users.approve(tenantId, 'linh', '2026-12-02T00:00:00.000Z')).toMatchObject({
      approvedAt: '2026-12-02T00:00:00.000Z',
    });
    expect(await users.approve(tenantId, 'linh', '2026-12-09T00:00:00.000Z')).toMatchObject({
      approvedAt: '2026-12-02T00:00:00.000Z',
    });
    expect(await users.approve(tenantId, 'nobody', now)).toBeNull();

    const settings = dynamoSettingsStore(data);
    expect(await settings.getBookingRules(tenantId)).toEqual(defaultBookingRules);
    const rules = {
      cancelCutoffHours: 12,
      bookingClosesMinutesBefore: 30,
      approveStudentsSince: now,
    };
    await settings.saveBookingRules(tenantId, rules);
    expect(await settings.getBookingRules(tenantId)).toEqual(rules);
  });
});
