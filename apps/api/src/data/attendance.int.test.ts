import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { localNames } from '../local-aws';
import { bookSeat, markAttendance, rosterOf } from './bookings';
import { createDb } from './client';
import { dynamoUserStore } from './user-store';

const { data } = createDb(localNames.table);
const tenantId = `test-${randomUUID()}`;
const slot = '2026-12-07T07:00:00.000Z';

async function sessionWith(...userIds: string[]) {
  const classId = `class-${randomUUID()}`;
  await data.entities.session
    .create({
      tenantId,
      classId,
      slot,
      startsAt: slot,
      endsAt: '2026-12-07T08:30:00.000Z',
      coachId: 'coach',
      capacity: 10,
    })
    .go();
  for (const userId of userIds) {
    await bookSeat(data, {
      tenantId,
      classId,
      slot,
      startsAt: slot,
      venue: 'Sports Hall',
      userId,
      bookingId: randomUUID(),
      createdAt: '2026-12-01T00:00:00.000Z',
    });
  }
  const mark = (ticks: Array<{ userId: string; attended: boolean; at: string }>) =>
    markAttendance(data, { tenantId, classId, slot, ticks, by: 'coach' });
  const attended = async () =>
    Object.fromEntries(
      (await rosterOf(data, tenantId, classId, slot)).map((b) => [b.userId, b.attended ?? null]),
    );
  return { classId, mark, attended };
}

const at = (minute: number) => `2026-12-07T07:${String(minute).padStart(2, '0')}:00.000Z`;

describe('markAttendance', () => {
  it('saves each tick once: a replay or an older tick changes nothing', async () => {
    const s = await sessionWith('linh', 'sam');
    const ticks = [
      { userId: 'linh', attended: true, at: at(5) },
      { userId: 'sam', attended: true, at: at(5) },
    ];
    expect(await s.mark(ticks)).toEqual([
      { userId: 'linh', outcome: 'saved' },
      { userId: 'sam', outcome: 'saved' },
    ]);
    // The phone sends its queue again after a flaky connection.
    expect(await s.mark(ticks)).toEqual([
      { userId: 'linh', outcome: 'unchanged' },
      { userId: 'sam', outcome: 'unchanged' },
    ]);

    // Sam was ticked by mistake and unticked; an older tick arriving late doesn't undo that.
    expect(await s.mark([{ userId: 'sam', attended: false, at: at(7) }])).toEqual([
      { userId: 'sam', outcome: 'saved' },
    ]);
    expect(await s.mark([{ userId: 'sam', attended: true, at: at(6) }])).toEqual([
      { userId: 'sam', outcome: 'unchanged' },
    ]);
    expect(await s.attended()).toEqual({ linh: true, sam: false });

    const parallel = await Promise.all(
      [1, 2, 3].map(() => s.mark([ticks[0] as (typeof ticks)[0]])),
    );
    expect(parallel.flat().map((r) => r.outcome)).toEqual(['unchanged', 'unchanged', 'unchanged']);
  });

  it('refuses ticks for students not booked or a cancelled session', async () => {
    const s = await sessionWith('linh');
    expect(await s.mark([{ userId: 'nobody', attended: true, at: at(5) }])).toEqual([
      { userId: 'nobody', outcome: 'not-booked' },
    ]);
    // Never created by the tick: patch only updates an existing booking.
    expect(Object.keys(await s.attended())).toEqual(['linh']);

    await data.entities.booking
      .patch({ tenantId, sessionId: `${s.classId}_${slot}`, userId: 'linh' })
      .set({ sessionCancelled: true })
      .go();
    expect(await s.mark([{ userId: 'linh', attended: true, at: at(5) }])).toEqual([
      { userId: 'linh', outcome: 'unchanged' },
    ]);
    expect(await s.attended()).toEqual({ linh: null });
  });
});

describe('getMany', () => {
  it('reads the users that exist', async () => {
    const users = dynamoUserStore(data);
    const t = `test-${randomUUID()}`;
    const now = '2026-12-01T00:00:00.000Z';
    for (const id of ['linh', 'sam']) {
      await users.ensure(
        t,
        { userId: id, email: `${id}@example.com`, name: id, roles: ['student'], locale: 'en' },
        now,
      );
    }
    expect((await users.getMany(t, ['linh', 'sam', 'nobody'])).map((u) => u.name).sort()).toEqual([
      'linh',
      'sam',
    ]);
    expect(await users.getMany(t, [])).toEqual([]);
  });
});
