import type { SkillLevel } from '@racket-club/core';
import type { ClassRecord, ScheduleStore, SessionRecord } from '../schedule-store';
import { type DataService, sessionIdOf } from './entities';

/** Bookings can land between our read and write; each retry reads the roster again. */
const MAX_ATTEMPTS = 8;
const backoff = (attempt: number) =>
  new Promise((r) => setTimeout(r, Math.random() * 10 * 2 ** attempt));

type ClassItem = NonNullable<
  Awaited<ReturnType<ReturnType<DataService['entities']['class']['get']>['go']>>['data']
>;
type SessionItem = Awaited<
  ReturnType<ReturnType<DataService['entities']['session']['query']['byClass']>['go']>
>['data'][number];

const toClass = (i: ClassItem): ClassRecord => ({
  classId: i.classId,
  coachId: i.coachId,
  name: { en: i.name, vi: i.nameVi ?? null },
  level: (i.level as SkillLevel | undefined) ?? null,
  venue: i.venue,
  capacity: i.capacity,
  price: { cents: i.priceCents, currency: i.currency, per: i.pricePer },
  weekday: i.weekday,
  startTime: i.startTime,
  durationMinutes: i.durationMinutes,
  term: { start: i.termStart, end: i.termEnd },
  timeZone: i.timeZone,
  active: i.active,
  createdAt: i.createdAt,
});

export const toSession = (i: SessionItem): SessionRecord => ({
  sessionId: i.sessionId as string,
  classId: i.classId,
  slot: i.slot,
  startsAt: i.startsAt,
  endsAt: i.endsAt,
  venue: i.venue ?? '',
  capacity: i.capacity,
  booked: i.booked,
  // Sessions written before the waitlist have no count; nobody is waiting for them.
  waiting: i.waiting ?? 0,
  cancelled: i.cancelled,
  oneOff: i.oneOff,
  movedByHand: i.movedByHand,
});

/** Classes (`CLASS#<id>` / `META`) and their sessions (`CLASS#<id>` / `SESSION#<slot>`). */
export function dynamoScheduleStore(data: DataService): ScheduleStore {
  const { class: klass, session, booking } = data.entities;

  /**
   * The session and its bookings, read consistently. The session's `booked` count and its
   * roster change together (bookSeat), so a write guarded by `booked = roster.length` fails if
   * anyone booked or cancelled since this read.
   */
  async function withRoster(tenantId: string, classId: string, slot: string) {
    const found = await session.get({ tenantId, classId, slot }).go({ consistent: true });
    if (!found.data) return null;
    const roster = await booking.query
      .roster({ tenantId, sessionId: sessionIdOf(classId, slot) })
      .go({ pages: 'all', consistent: true });
    return { session: found.data, bookings: roster.data };
  }

  /** Run a guarded write until it lands, or give up after MAX_ATTEMPTS. */
  async function retrying<T>(what: string, attempt: () => Promise<T | 'retry'>): Promise<T> {
    for (let n = 1; ; n++) {
      const result = await attempt();
      if (result !== 'retry') return result;
      if (n >= MAX_ATTEMPTS) throw new Error(`${what}: still changing after ${n} attempts`);
      await backoff(n);
    }
  }

  return {
    async createClass(tenantId, cls, generated) {
      const { canceled, data: results } = await data.transaction
        .write(({ class: c, session: s }) => [
          c
            .create({
              tenantId,
              classId: cls.classId,
              coachId: cls.coachId,
              name: cls.name.en,
              nameVi: cls.name.vi ?? undefined,
              level: cls.level ?? undefined,
              venue: cls.venue,
              capacity: cls.capacity,
              priceCents: cls.price.cents,
              pricePer: cls.price.per,
              currency: cls.price.currency,
              weekday: cls.weekday,
              startTime: cls.startTime,
              durationMinutes: cls.durationMinutes,
              termStart: cls.term.start,
              termEnd: cls.term.end,
              timeZone: cls.timeZone,
              active: cls.active,
              createdAt: cls.createdAt,
            })
            .commit(),
          ...generated.map((g) =>
            s
              .create({
                tenantId,
                classId: cls.classId,
                slot: g.slot,
                startsAt: g.startsAt,
                endsAt: g.endsAt,
                coachId: cls.coachId,
                venue: cls.venue,
                capacity: cls.capacity,
              })
              .commit(),
          ),
        ])
        .go();
      if (canceled) {
        throw new Error(
          `Creating class ${cls.classId} failed: ${results.map((r) => r.code).join(', ')}`,
        );
      }
    },
    async listClasses(tenantId) {
      const res = await klass.query.all({ tenantId }).go({ pages: 'all' });
      return res.data.map(toClass);
    },
    async getClass(tenantId, classId) {
      const found = await klass.get({ tenantId, classId }).go();
      if (!found.data) return null;
      const res = await session.query.byClass({ tenantId, classId }).go({ pages: 'all' });
      return {
        class: toClass(found.data),
        sessions: res.data.map(toSession).sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
      };
    },
    async saveClass(tenantId, cls, sessionSlots) {
      const { classId } = cls;
      const remove: Array<'nameVi' | 'level'> = [];
      if (!cls.name.vi) remove.push('nameVi');
      if (!cls.level) remove.push('level');
      const { canceled, data: results } = await data.transaction
        .write(({ class: c, session: s }) => {
          // `patch` only updates an existing item, so a deleted class isn't recreated.
          const update = c.patch({ tenantId, classId }).set({
            name: cls.name.en,
            ...(cls.name.vi && { nameVi: cls.name.vi }),
            ...(cls.level && { level: cls.level }),
            venue: cls.venue,
            capacity: cls.capacity,
            priceCents: cls.price.cents,
            pricePer: cls.price.per,
            weekday: cls.weekday,
            startTime: cls.startTime,
            durationMinutes: cls.durationMinutes,
            termStart: cls.term.start,
            termEnd: cls.term.end,
          });
          return [
            (remove.length ? update.remove(remove) : update).commit(),
            ...sessionSlots.map((slot) =>
              s
                .patch({ tenantId, classId, slot })
                .set({ capacity: cls.capacity })
                .where((a, op) => op.lte(a.booked, cls.capacity))
                .commit(),
            ),
          ];
        })
        .go();
      if (!canceled) return { kind: 'saved' };
      const codes = results.map((r) => r.code);
      if (codes[0] === 'ConditionalCheckFailed') return { kind: 'rejected', reason: 'not-found' };
      if (codes.includes('ConditionalCheckFailed')) {
        return { kind: 'rejected', reason: 'over-capacity' };
      }
      throw new Error(`Saving class ${classId} failed: ${codes.join(', ')}`);
    },

    cancelSession(tenantId, classId, slot) {
      return retrying(`Cancelling session ${classId} ${slot}`, async () => {
        const current = await withRoster(tenantId, classId, slot);
        if (!current) return { kind: 'rejected', reason: 'not-found' } as const;
        if (current.session.cancelled) {
          return { kind: 'rejected', reason: 'already-cancelled' } as const;
        }
        const n = current.bookings.length;
        const { canceled } = await data.transaction
          .write(({ session: s, booking: b }) => [
            s
              .patch({ tenantId, classId, slot })
              .set({ cancelled: true })
              .where((a, op) => `${op.eq(a.booked, n)} AND ${op.eq(a.cancelled, false)}`)
              .commit(),
            ...current.bookings.map((bk) =>
              b
                .patch({ tenantId, sessionId: bk.sessionId, userId: bk.userId })
                .set({ sessionCancelled: true })
                .commit(),
            ),
          ])
          .go();
        return canceled ? 'retry' : ({ kind: 'cancelled', bookings: n } as const);
      });
    },

    changeSession(tenantId, classId, slot, changes) {
      // Only these change: callers may pass a planned update that also carries the slot.
      const { startsAt, endsAt, venue, movedByHand } = changes;
      const sessionSet = {
        ...(startsAt && { startsAt }),
        ...(endsAt && { endsAt }),
        ...(venue && { venue }),
        ...(movedByHand !== undefined && { movedByHand }),
      };
      const bookingSet = { ...(startsAt && { startsAt }), ...(venue && { venue }) };
      return retrying(`Changing session ${classId} ${slot}`, async () => {
        const current = await withRoster(tenantId, classId, slot);
        if (!current) return { kind: 'rejected', reason: 'not-found' } as const;
        if (current.session.cancelled) return { kind: 'rejected', reason: 'cancelled' } as const;
        const n = current.bookings.length;
        const touchBookings = Object.keys(bookingSet).length > 0;
        const { canceled } = await data.transaction
          .write(({ session: s, booking: b }) => [
            s
              .patch({ tenantId, classId, slot })
              .set(sessionSet)
              .where((a, op) => `${op.eq(a.booked, n)} AND ${op.eq(a.cancelled, false)}`)
              .commit(),
            ...(touchBookings ? current.bookings : []).map((bk) =>
              b
                .patch({ tenantId, sessionId: bk.sessionId, userId: bk.userId })
                .set(bookingSet)
                .commit(),
            ),
          ])
          .go();
        if (canceled) return 'retry';
        return {
          kind: 'changed',
          session: toSession({ ...current.session, ...sessionSet }),
          bookings: n,
        } as const;
      });
    },

    async addSession(tenantId, classId, times, opts) {
      const found = await klass.get({ tenantId, classId }).go();
      if (!found.data) return { kind: 'rejected', reason: 'not-found' };
      const cls = found.data;
      try {
        const created = await session
          .create({
            tenantId,
            classId,
            slot: times.startsAt,
            startsAt: times.startsAt,
            endsAt: times.endsAt,
            coachId: cls.coachId,
            venue: cls.venue,
            capacity: cls.capacity,
            oneOff: opts.oneOff,
          })
          .go();
        return { kind: 'added', session: toSession(created.data) };
      } catch (err) {
        // `create` refuses an existing key: a session already has this slot.
        if (
          (err as { cause?: { name?: string } }).cause?.name === 'ConditionalCheckFailedException'
        ) {
          return { kind: 'rejected', reason: 'slot-taken' };
        }
        throw err;
      }
    },
  };
}
