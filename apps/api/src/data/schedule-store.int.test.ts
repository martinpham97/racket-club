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

  it('edits name, level and price, removing what was cleared', async () => {
    const { tenantId, cls } = await created();
    const updated = await store.updateClass(tenantId, cls.classId, {
      name: { en: 'Starters', vi: null },
      level: null,
      price: { cents: 9000, per: 'term' },
    });
    expect(updated).toMatchObject({
      name: { en: 'Starters', vi: null },
      level: null,
      price: { cents: 9000, currency: 'AUD', per: 'term' },
    });
    expect((await store.getClass(tenantId, cls.classId))?.class).toEqual(updated);
    expect(await store.updateClass(tenantId, 'missing', { level: null })).toBeNull();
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
