import type { SkillLevel } from '@racket-club/core';
import {
  applyChanges,
  type ClassRecord,
  type ScheduleStore,
  type SessionRecord,
} from '../schedule-store';
import type { DataService } from './entities';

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

const toSession = (i: SessionItem): SessionRecord => ({
  sessionId: i.sessionId as string,
  classId: i.classId,
  slot: i.slot,
  startsAt: i.startsAt,
  endsAt: i.endsAt,
  venue: i.venue ?? '',
  capacity: i.capacity,
  booked: i.booked,
  cancelled: i.cancelled,
});

/** Classes (`CLASS#<id>` / `META`) and their sessions (`CLASS#<id>` / `SESSION#<slot>`). */
export function dynamoScheduleStore(data: DataService): ScheduleStore {
  const { class: klass, session } = data.entities;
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
    async updateClass(tenantId, classId, changes) {
      const found = await klass.get({ tenantId, classId }).go();
      if (!found.data) return null;
      const next = applyChanges(toClass(found.data), changes);
      // `patch` only updates an existing item, so a class deleted since the read isn't recreated.
      let update = klass
        .patch({ tenantId, classId })
        .set({ name: next.name.en, priceCents: next.price.cents, pricePer: next.price.per });
      const remove: Array<'nameVi' | 'level'> = [];
      if (next.name.vi) update = update.set({ nameVi: next.name.vi });
      else remove.push('nameVi');
      if (next.level) update = update.set({ level: next.level });
      else remove.push('level');
      if (remove.length) update = update.remove(remove);
      await update.go();
      return next;
    },
  };
}
