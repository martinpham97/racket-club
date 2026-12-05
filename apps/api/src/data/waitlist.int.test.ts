import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { localNames } from '../local-aws';
import {
  bookSeat,
  cancelOwnBooking,
  fillFromWaitlist,
  joinWaitlist,
  leaveWaitlist,
  waitlistOf,
} from './bookings';
import { createDb } from './client';
import { sessionIdOf } from './entities';

const { data } = createDb(localNames.table);
const tenantId = `test-${randomUUID()}`;
const slot = '2026-12-07T07:00:00.000Z';
const now = '2026-12-01T00:00:00.000Z';

/** A session with `booked` students in it (`in-1`, `in-2`, ...) and `waiting` on its waitlist. */
async function fullSession(capacity: number, waiting: number) {
  const classId = `class-${randomUUID()}`;
  await data.entities.session
    .create({
      tenantId,
      classId,
      slot,
      startsAt: slot,
      endsAt: '2026-12-07T08:30:00.000Z',
      coachId: 'coach',
      capacity,
    })
    .go();
  const ids = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => `${prefix}-${i + 1}`);
  const booked = ids('in', capacity);
  for (const userId of booked) expect((await book(classId, userId)).kind).toBe('booked');
  // Joined one after another, a second apart, so the order is unambiguous.
  const waiters = ids('wait', waiting);
  for (const [i, userId] of waiters.entries()) {
    const joinedAt = new Date(Date.parse(now) + i * 1000).toISOString();
    expect(await joinWaitlist(data, { tenantId, userId, classId, slot, joinedAt })).toEqual({
      kind: 'joined',
    });
  }
  return { classId, booked, waiters };
}

const book = (classId: string, userId: string) =>
  bookSeat(data, {
    tenantId,
    classId,
    slot,
    startsAt: slot,
    venue: 'Sports Hall',
    userId,
    bookingId: randomUUID(),
    createdAt: now,
  });

const cancel = (classId: string, userId: string) =>
  cancelOwnBooking(data, { tenantId, userId, classId, slot, now });

/** The session's counts next to what is really there. */
async function state(classId: string) {
  const sessionId = sessionIdOf(classId, slot);
  const [session, roster, queue] = await Promise.all([
    data.entities.session.get({ tenantId, classId, slot }).go({ consistent: true }),
    data.entities.booking.query
      .roster({ tenantId, sessionId })
      .go({ pages: 'all', consistent: true }),
    data.entities.waitlist.query
      .queue({ tenantId, sessionId })
      .go({ pages: 'all', consistent: true }),
  ]);
  return {
    booked: session.data?.booked,
    waiting: session.data?.waiting,
    roster: roster.data.map((b) => b.userId).sort(),
    queue: queue.data.map((w) => w.userId).sort(),
  };
}

describe('waitlist', () => {
  it('promotes each waiting student once, in order, under parallel cancels', async () => {
    const { classId, booked, waiters } = await fullSession(8, 5);
    const leaving = booked.slice(0, 7);

    const results = await Promise.all(leaving.map((u) => cancel(classId, u)));

    expect(results.every((r) => r.kind === 'cancelled')).toBe(true);
    const promoted = results.flatMap((r) =>
      r.kind === 'cancelled' && r.promoted ? [r.promoted.userId] : [],
    );
    // Five waited, seven left: all five got a seat, once each, and two seats stand free.
    expect(promoted.sort()).toEqual([...waiters].sort());
    expect(await state(classId)).toEqual({
      booked: 6,
      waiting: 0,
      roster: [booked[7], ...waiters].sort(),
      queue: [],
    });
  });

  it('gives the seats to the first in the queue when fewer leave than wait', async () => {
    const { classId, booked, waiters } = await fullSession(6, 5);

    const results = await Promise.all(booked.slice(0, 3).map((u) => cancel(classId, u)));

    const promoted = results.flatMap((r) =>
      r.kind === 'cancelled' && r.promoted ? [r.promoted.userId] : [],
    );
    expect(promoted.sort()).toEqual(waiters.slice(0, 3));
    const after = await state(classId);
    expect(after).toMatchObject({ booked: 6, waiting: 2, queue: waiters.slice(3) });
    expect(after.roster).toHaveLength(6);
    expect(await waitlistOf(data, tenantId, 'wait-4')).toEqual([
      { sessionId: sessionIdOf(classId, slot), classId, slot, place: 1 },
    ]);
  });

  it('promotes one by one in the order students joined', async () => {
    const { classId, booked } = await fullSession(2, 3);
    const order: string[] = [];
    for (const userId of booked) {
      const r = await cancel(classId, userId);
      if (r.kind === 'cancelled' && r.promoted) order.push(r.promoted.userId);
    }
    expect(order).toEqual(['wait-1', 'wait-2']);
    // Marked, so the stream also announces booking.promoted to them.
    const promotedSeat = await data.entities.booking
      .get({ tenantId, sessionId: sessionIdOf(classId, slot), userId: 'wait-1' })
      .go();
    expect(promotedSeat.data?.fromWaitlist).toBe(true);
    expect(await state(classId)).toMatchObject({ booked: 2, waiting: 1, queue: ['wait-3'] });
  });

  it('never overbooks or strands a seat when joins race cancels', async () => {
    for (let round = 0; round < 5; round++) {
      const { classId, booked } = await fullSession(3, 0);
      const outcomes = await Promise.all([
        cancel(classId, booked[0] as string),
        cancel(classId, booked[1] as string),
        ...['x', 'y', 'z'].map((userId) =>
          joinWaitlist(data, { tenantId, userId, classId, slot, joinedAt: now }),
        ),
      ]);
      const s = await state(classId);
      expect(s.booked).toBe(s.roster.length);
      expect(s.booked).toBeLessThanOrEqual(3);
      expect(s.waiting).toBe(s.queue.length);
      // Nobody waits while a seat stands free.
      if (s.waiting) expect(s.booked).toBe(3);
      const joined = ['x', 'y', 'z'].filter((_, i) => outcomes[i + 2]?.kind === 'joined');
      for (const u of joined) expect([...s.roster, ...s.queue]).toContain(u);
    }
  });

  it('only queues for a full session, once, and not for a seat already held', async () => {
    const { classId, booked } = await fullSession(1, 0);
    const join = (userId: string) =>
      joinWaitlist(data, { tenantId, userId, classId, slot, joinedAt: now });
    expect(await join(booked[0] as string)).toEqual({ kind: 'rejected', reason: 'already-booked' });
    expect(await join('linh')).toEqual({ kind: 'joined' });
    expect(await join('linh')).toEqual({ kind: 'rejected', reason: 'already-waiting' });

    expect(await leaveWaitlist(data, { tenantId, userId: 'linh', classId, slot })).toEqual({
      kind: 'left',
    });
    expect(await leaveWaitlist(data, { tenantId, userId: 'linh', classId, slot })).toEqual({
      kind: 'rejected',
      reason: 'not-waiting',
    });
    // Leaving put the count back, so the cancel frees the seat instead of promoting.
    expect(await cancel(classId, booked[0] as string)).toMatchObject({
      kind: 'cancelled',
      promoted: null,
    });
    expect(await join('sam')).toEqual({ kind: 'rejected', reason: 'not-full' });
    expect(await state(classId)).toEqual({ booked: 0, waiting: 0, roster: [], queue: [] });
  });

  it('fills new seats from the queue, and skips a student who booked meanwhile', async () => {
    const { classId, booked, waiters } = await fullSession(2, 4);
    // The coach adds two seats; wait-1 notices first and books one of them directly.
    await data.entities.session.patch({ tenantId, classId, slot }).set({ capacity: 4 }).go();
    expect((await book(classId, 'wait-1')).kind).toBe('booked');

    const promoted = await fillFromWaitlist(data, { tenantId, classId, slot, now });
    expect(promoted.map((p) => p.userId)).toEqual(['wait-2']);
    expect(await state(classId)).toEqual({
      booked: 4,
      waiting: 2,
      roster: [...booked, 'wait-1', 'wait-2'].sort(),
      queue: ['wait-3', 'wait-4'],
    });

    // Once more, and wait-3 books the new seat directly: the next cancel skips them for wait-4.
    await data.entities.session.patch({ tenantId, classId, slot }).set({ capacity: 5 }).go();
    expect((await book(classId, 'wait-3')).kind).toBe('booked');
    expect(await cancel(classId, booked[0] as string)).toMatchObject({
      promoted: { userId: 'wait-4' },
    });
    expect(await state(classId)).toEqual({
      booked: 5,
      waiting: 0,
      roster: [booked[1], ...waiters].sort(),
      queue: [],
    });
  });
});
