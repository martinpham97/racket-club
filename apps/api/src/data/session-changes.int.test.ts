import { randomUUID } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { type DomainEvent, generateSessions, parseClassTemplate } from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app';
import { mockAuth } from '../auth';
import { domainEventsFrom } from '../events/from-stream';
import { streamReader } from '../events/local-loop';
import { memoryInboxStore } from '../inbox-store';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { memorySettingsStore } from '../settings-store';
import { memoryUserStore } from '../users';
import { dynamoBookingStore } from './booking-store';
import { bookSeat } from './bookings';
import { createDb } from './client';
import { createEntities, sessionIdOf } from './entities';
import { dynamoScheduleStore } from './schedule-store';

const { data } = createDb(localNames.table);
const store = dynamoScheduleStore(data);

async function classWithSessions(capacity = 10) {
  const parsed = parseClassTemplate({
    name: { en: 'Beginners' },
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity,
    price: { cents: 2500, per: 'session' },
    term: { start: '2027-03-22', end: '2027-04-12' },
  });
  if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
  const tenantId = `test-${randomUUID()}`;
  const cls = newClass(parsed.value, {
    classId: randomUUID(),
    coachId: 'coach',
    currency: 'AUD',
    timeZone: 'Australia/Sydney',
    now: '2026-12-01T00:00:00.000Z',
  });
  const sessions = generateSessions(parsed.value, cls.timeZone);
  await store.createClass(tenantId, cls, sessions);
  const first = sessions[0];
  if (!first) throw new Error('no sessions');
  const book = (userId: string) =>
    bookSeat(data, {
      tenantId,
      classId: cls.classId,
      slot: first.slot,
      startsAt: first.startsAt,
      venue: 'Sports Hall',
      userId,
      bookingId: randomUUID(),
      createdAt: '2026-12-01T00:00:00.000Z',
    });
  const roster = async () =>
    (
      await data.entities.booking.query
        .roster({ tenantId, sessionId: sessionIdOf(cls.classId, first.slot) })
        .go({ pages: 'all' })
    ).data;
  return { tenantId, classId: cls.classId, slot: first.slot, book, roster };
}

/** This tenant's domain events from the table's stream, once `count` have arrived. */
async function eventsFor(
  reader: ReturnType<typeof streamReader>,
  tenantId: string,
  names: string[],
  count: number,
) {
  const events: DomainEvent[] = [];
  for (let i = 0; i < 50 && events.length < count; i++) {
    const records = await reader.next();
    events.push(
      ...records
        .flatMap(domainEventsFrom)
        .filter((e) => e.tenantId === tenantId && names.includes(e.name)),
    );
    if (events.length < count) await new Promise((r) => setTimeout(r, 100));
  }
  return events;
}

describe('cancelling and moving sessions', () => {
  it('emits one session.cancelled event per booked student', async () => {
    const reader = streamReader(localNames.table, 'latest');
    await reader.next(); // start reading from here
    const s = await classWithSessions();
    for (const u of ['linh', 'sam', 'an']) expect((await s.book(u)).kind).toBe('booked');

    expect(await store.cancelSession(s.tenantId, s.classId, s.slot)).toEqual({
      kind: 'cancelled',
      bookings: 3,
    });

    const events = await eventsFor(reader, s.tenantId, ['session.cancelled'], 3);
    expect(events.map((e) => (e.payload as { userId: string }).userId).sort()).toEqual([
      'an',
      'linh',
      'sam',
    ]);
    expect(new Set(events.map((e) => e.id)).size).toBe(3);
    expect((await s.roster()).every((b) => b.sessionCancelled)).toBe(true);
    expect(await s.book('late')).toEqual({ kind: 'rejected', reason: 'unavailable' });
    expect(await store.cancelSession(s.tenantId, s.classId, s.slot)).toEqual({
      kind: 'rejected',
      reason: 'already-cancelled',
    });
  });

  it('moves a session with its bookings, keeping its slot and seat count', async () => {
    const reader = streamReader(localNames.table, 'latest');
    await reader.next();
    const s = await classWithSessions();
    for (const u of ['linh', 'sam']) await s.book(u);
    const to = { startsAt: '2027-03-23T07:00:00.000Z', endsAt: '2027-03-23T08:30:00.000Z' };

    const moved = await store.changeSession(s.tenantId, s.classId, s.slot, {
      ...to,
      movedByHand: true,
    });
    expect(moved).toMatchObject({
      kind: 'changed',
      bookings: 2,
      session: { slot: s.slot, ...to, booked: 2, movedByHand: true },
    });
    expect((await s.roster()).map((b) => b.startsAt)).toEqual([to.startsAt, to.startsAt]);
    const events = await eventsFor(reader, s.tenantId, ['session.moved'], 2);
    expect(events.map((e) => e.payload)).toEqual([
      expect.objectContaining({ from: s.slot, to: to.startsAt }),
      expect.objectContaining({ from: s.slot, to: to.startsAt }),
    ]);
    // Still bookable by its slot, at its new time.
    expect((await s.book('an')).kind).toBe('booked');
  });

  it('emits one session.venue_changed event per booked student', async () => {
    const reader = streamReader(localNames.table, 'latest');
    await reader.next();
    const s = await classWithSessions();
    for (const u of ['linh', 'sam']) await s.book(u);

    const changed = await store.changeSession(s.tenantId, s.classId, s.slot, { venue: 'Court 9' });
    expect(changed).toMatchObject({
      kind: 'changed',
      session: { venue: 'Court 9', movedByHand: false },
    });
    expect((await s.roster()).map((b) => b.venue)).toEqual(['Court 9', 'Court 9']);
    const events = await eventsFor(
      reader,
      s.tenantId,
      ['session.venue_changed', 'session.moved'],
      2,
    );
    expect(events.map((e) => [e.name, e.payload])).toEqual([
      ['session.venue_changed', expect.objectContaining({ from: 'Sports Hall', to: 'Court 9' })],
      ['session.venue_changed', expect.objectContaining({ from: 'Sports Hall', to: 'Court 9' })],
    ]);
  });

  it('marks a booking that lands between reading the roster and cancelling', async () => {
    const s = await classWithSessions();
    await s.book('early');
    // A store whose first transaction lets a student book just before it is sent, as if
    // they tapped Book while the coach's cancel was in flight.
    let armed = true;
    const dynamo = new DynamoDBClient({});
    dynamo.middlewareStack.add(
      (next, context) => async (args) => {
        if (armed && context.commandName === 'TransactWriteItemsCommand') {
          armed = false;
          expect((await s.book('sneaky')).kind).toBe('booked');
        }
        return next(args);
      },
      { step: 'initialize', name: 'bookFirst' },
    );
    const racing = dynamoScheduleStore(
      createEntities(DynamoDBDocumentClient.from(dynamo), localNames.table),
    );

    expect(await racing.cancelSession(s.tenantId, s.classId, s.slot)).toEqual({
      kind: 'cancelled',
      bookings: 2,
    });
    const roster = await s.roster();
    expect(roster.map((b) => [b.userId, b.sessionCancelled]).sort()).toEqual([
      ['early', true],
      ['sneaky', true],
    ]);
  });

  it('adds a one-off session once per slot', async () => {
    const s = await classWithSessions();
    const times = { startsAt: '2027-04-09T23:00:00.000Z', endsAt: '2027-04-10T00:30:00.000Z' };
    expect(await store.addSession(s.tenantId, s.classId, times, { oneOff: true })).toMatchObject({
      kind: 'added',
      session: {
        slot: times.startsAt,
        capacity: 10,
        booked: 0,
        venue: 'Sports Hall',
        oneOff: true,
      },
    });
    expect(await store.addSession(s.tenantId, s.classId, times, { oneOff: true })).toEqual({
      kind: 'rejected',
      reason: 'slot-taken',
    });
    expect(await store.addSession(s.tenantId, 'missing', times, { oneOff: true })).toEqual({
      kind: 'rejected',
      reason: 'not-found',
    });
  });

  it('edits a class through the API: bookings follow a new time, capacity stays above bookings', async () => {
    const app = createApp({
      plugins: [],
      settings: memorySettingsStore(),
      users: memoryUserStore(),
      schedule: store,
      bookings: dynamoBookingStore(data),
      inbox: memoryInboxStore(),
      auth: mockAuth,
      env: {},
      clock: { now: () => new Date('2026-12-01T00:00:00.000Z') },
      tenantOf: () => tenantId,
    });
    const tenantId = `test-${randomUUID()}`;
    const coach = {
      'x-mock-user': JSON.stringify({ id: 'coach', email: 'c@example.com', roles: ['owner'] }),
      'content-type': 'application/json',
    };
    const created = await app.request('/api/admin/classes', {
      method: 'POST',
      headers: coach,
      body: JSON.stringify({
        name: { en: 'Beginners' },
        venue: 'Sports Hall',
        weekday: 1,
        startTime: '18:00',
        durationMinutes: 90,
        capacity: 4,
        price: { cents: 2500, per: 'session' },
        term: { start: '2027-03-22', end: '2027-04-12' },
      }),
    });
    const { class: cls, sessions } = (await created.json()) as {
      class: { classId: string };
      sessions: Array<{ slot: string; startsAt: string }>;
    };
    const first = sessions[0];
    if (!first) throw new Error('no sessions');
    for (const u of ['linh', 'sam']) {
      await bookSeat(data, {
        tenantId,
        classId: cls.classId,
        slot: first.slot,
        startsAt: first.startsAt,
        venue: 'Sports Hall',
        userId: u,
        bookingId: randomUUID(),
        createdAt: '2026-12-01T00:00:00.000Z',
      });
    }
    const patch = (body: unknown) =>
      app.request(`/api/admin/classes/${cls.classId}`, {
        method: 'PATCH',
        headers: coach,
        body: JSON.stringify(body),
      });

    const full = await patch({ capacity: 1 });
    expect([full.status, await full.json()]).toEqual([
      409,
      { error: 'over-capacity', sessions: [{ slot: first.slot, booked: 2 }] },
    ]);

    // The coach moves the second session by hand; a class-wide time change leaves it there.
    const second = sessions[1];
    if (!second) throw new Error('no second session');
    const handMoved = await app.request(
      `/api/admin/classes/${cls.classId}/sessions/${encodeURIComponent(second.slot)}`,
      {
        method: 'PATCH',
        headers: coach,
        body: JSON.stringify({ date: '2027-03-30', startTime: '19:00' }),
      },
    );
    expect(await handMoved.json()).toMatchObject({ session: { movedByHand: true } });

    const later = await patch({ startTime: '19:30', capacity: 6 });
    expect(await later.json()).toMatchObject({ sessions: { updated: 3, added: 0, cancelled: 0 } });
    const kept = await store.getClass(tenantId, cls.classId);
    expect(kept?.sessions.find((x) => x.slot === second.slot)).toMatchObject({
      startsAt: '2027-03-30T08:00:00.000Z',
      movedByHand: true,
    });

    const overridden = await patch({ startTime: '19:30', overrideMoved: true });
    expect(await overridden.json()).toMatchObject({ sessions: { updated: 1 } });
    const back = await store.getClass(tenantId, cls.classId);
    expect(back?.sessions.find((x) => x.slot === second.slot)).toMatchObject({
      startsAt: '2027-03-29T08:30:00.000Z',
      movedByHand: false,
    });

    // A new venue reaches every upcoming session and each booked student's booking.
    const moved = await patch({ venue: 'Court 9' });
    expect(await moved.json()).toMatchObject({ sessions: { updated: 4 } });
    const booked = await data.entities.booking.query
      .roster({ tenantId, sessionId: sessionIdOf(cls.classId, first.slot) })
      .go({ pages: 'all' });
    expect(booked.data.map((b) => b.venue)).toEqual(['Court 9', 'Court 9']);
    const roster = await data.entities.booking.query
      .roster({ tenantId, sessionId: sessionIdOf(cls.classId, first.slot) })
      .go({ pages: 'all' });
    expect(roster.data.map((b) => b.startsAt)).toEqual([
      '2027-03-22T08:30:00.000Z',
      '2027-03-22T08:30:00.000Z',
    ]);
    const view = await store.getClass(tenantId, cls.classId);
    expect(view?.sessions.map((x) => [x.capacity, x.booked])[0]).toEqual([6, 2]);
  });
});
