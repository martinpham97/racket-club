import { randomUUID } from 'node:crypto';
import { generateSessions, parseClassTemplate } from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import { localNames } from '../local-aws';
import { newClass } from '../schedule-store';
import { bookSeat } from './bookings';
import { createDb } from './client';
import { dynamoScheduleStore } from './schedule-store';

const { data } = createDb(localNames.table);
const store = dynamoScheduleStore(data);

function template() {
  const parsed = parseClassTemplate({
    name: { en: 'Beginners', vi: 'Người mới bắt đầu' },
    level: 'beginner',
    venue: 'Sports Hall',
    weekday: 1,
    startTime: '18:00',
    durationMinutes: 90,
    capacity: 2,
    price: { cents: 2500, per: 'session' },
    term: { start: '2027-03-22', end: '2027-04-12' },
  });
  if (parsed.kind !== 'valid') throw new Error(parsed.fields.join());
  return parsed.value;
}

async function created() {
  const tenantId = `test-${randomUUID()}`;
  const t = template();
  const cls = newClass(t, {
    classId: randomUUID(),
    coachId: 'coach',
    currency: 'AUD',
    timeZone: 'Australia/Sydney',
    now: '2026-12-01T00:00:00.000Z',
  });
  const sessions = generateSessions(t, cls.timeZone);
  await store.createClass(tenantId, cls, sessions);
  return { tenantId, cls, sessions };
}

describe('dynamoScheduleStore', () => {
  it('writes the class and its sessions, and reads them back', async () => {
    const { tenantId, cls } = await created();
    expect(await store.listClasses(tenantId)).toEqual([cls]);
    const found = await store.getClass(tenantId, cls.classId);
    expect(found?.class).toEqual(cls);
    expect(found?.sessions.map((s) => [s.startsAt, s.slot === s.startsAt, s.booked])).toEqual([
      ['2027-03-22T07:00:00.000Z', true, 0],
      ['2027-03-29T07:00:00.000Z', true, 0],
      ['2027-04-05T08:00:00.000Z', true, 0],
      ['2027-04-12T08:00:00.000Z', true, 0],
    ]);
    expect(await store.getClass(tenantId, 'missing')).toBeNull();
  });

  it('writes nothing when the class already exists', async () => {
    const { tenantId, cls, sessions } = await created();
    const extra = [{ slot: 'x', startsAt: 'x', endsAt: 'x' }];
    await expect(store.createClass(tenantId, cls, [...sessions, ...extra])).rejects.toThrow();
    expect((await store.getClass(tenantId, cls.classId))?.sessions).toHaveLength(4);
  });

  it('saves an edited class, clearing what was removed', async () => {
    const { tenantId, cls } = await created();
    const edited = { ...cls, name: { en: 'Starters', vi: null }, level: null, startTime: '19:30' };
    expect(await store.saveClass(tenantId, edited, [])).toEqual({ kind: 'saved' });
    expect((await store.getClass(tenantId, cls.classId))?.class).toEqual(edited);
    expect(await store.saveClass(tenantId, { ...edited, classId: 'missing' }, [])).toEqual({
      kind: 'rejected',
      reason: 'not-found',
    });
  });

  it('gives sessions the new capacity, but never below what is booked', async () => {
    const { tenantId, cls, sessions } = await created(); // capacity 2
    const [first, second] = sessions.map((s) => s.slot);
    if (!first || !second) throw new Error('no sessions');
    for (const u of ['a', 'b']) {
      await bookSeat(data, {
        tenantId,
        classId: cls.classId,
        slot: first,
        startsAt: first,
        venue: 'Sports Hall',
        userId: u,
        bookingId: randomUUID(),
        createdAt: '2026-12-01T00:00:00.000Z',
      });
    }
    const smaller = { ...cls, capacity: 1, venue: 'Court 9' };
    expect(await store.saveClass(tenantId, smaller, [first, second])).toEqual({
      kind: 'rejected',
      reason: 'over-capacity',
    });
    const after = await store.getClass(tenantId, cls.classId);
    expect([after?.class.capacity, after?.sessions[1]?.capacity]).toEqual([2, 2]); // nothing changed

    const bigger = { ...cls, capacity: 3, venue: 'Court 9' };
    expect(await store.saveClass(tenantId, bigger, [first, second])).toEqual({ kind: 'saved' });
    const saved = await store.getClass(tenantId, cls.classId);
    // Capacity only: a new venue reaches sessions through changeSession, which tells students.
    expect(saved?.sessions.slice(0, 2).map((s) => [s.capacity, s.venue])).toEqual([
      [3, 'Sports Hall'],
      [3, 'Sports Hall'],
    ]);
    expect(saved?.sessions[2]?.capacity).toBe(2); // not listed, not touched
  });

  it('books generated sessions by slot, up to their capacity', async () => {
    const { tenantId, cls, sessions } = await created();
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
    expect((await book('a')).kind).toBe('booked');
    expect((await book('b')).kind).toBe('booked');
    expect(await book('c')).toEqual({ kind: 'rejected', reason: 'full' });
    expect((await store.getClass(tenantId, cls.classId))?.sessions[0]?.booked).toBe(2);
  });
});
