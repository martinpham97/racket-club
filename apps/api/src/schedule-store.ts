import {
  type ClassTemplate,
  formatLocalDate,
  type GeneratedSession,
  type PricePer,
  parseLocalDate,
  type SkillLevel,
} from '@racket-club/core';
import { sessionIdOf } from './data/entities';

/** A class as the admin console sees it: the template, in the coach's wall-clock time. */
export interface ClassRecord {
  classId: string;
  coachId: string;
  name: { en: string; vi: string | null };
  level: SkillLevel | null;
  venue: string;
  capacity: number;
  price: { cents: number; currency: string; per: PricePer };
  weekday: number;
  startTime: string; // HH:MM
  durationMinutes: number;
  term: { start: string; end: string }; // YYYY-MM-DD
  /** The timezone the sessions were generated in. */
  timeZone: string;
  active: boolean;
  createdAt: string;
}

export interface SessionRecord {
  sessionId: string;
  classId: string;
  slot: string;
  startsAt: string;
  endsAt: string;
  venue: string;
  capacity: number;
  booked: number;
  cancelled: boolean;
  oneOff: boolean;
  movedByHand: boolean;
}

export interface ScheduleStore {
  /** The class and all its sessions, in one write: none are created if any fails. */
  createClass(tenantId: string, cls: ClassRecord, sessions: GeneratedSession[]): Promise<void>;
  listClasses(tenantId: string): Promise<ClassRecord[]>;
  /** The class with its sessions in start order, or null. */
  getClass(
    tenantId: string,
    classId: string,
  ): Promise<{ class: ClassRecord; sessions: SessionRecord[] } | null>;
  /**
   * Save an edited class and give the listed sessions its capacity, in one write that fails if
   * any of them has more students booked than the new capacity.
   */
  saveClass(tenantId: string, cls: ClassRecord, sessionSlots: string[]): Promise<SaveClassResult>;
  /**
   * Cancel a session and mark every booking in it, in one write. Each marked booking becomes a
   * `session.cancelled` event for that student.
   */
  cancelSession(tenantId: string, classId: string, slot: string): Promise<CancelSessionResult>;
  /**
   * Change a session's times and/or venue; it keeps its slot, id and bookings. Each booking
   * follows in the same write and becomes a `session.moved` or `session.venue_changed` event.
   * `movedByHand` sets or clears the mark when given.
   */
  changeSession(
    tenantId: string,
    classId: string,
    slot: string,
    changes: SessionChanges,
  ): Promise<ChangeSessionResult>;
  /** A session of the class at `times`, with the class's venue and capacity. */
  addSession(
    tenantId: string,
    classId: string,
    times: SessionTimes,
    opts: { oneOff: boolean },
  ): Promise<AddSessionResult>;
}

export interface SessionTimes {
  startsAt: string;
  endsAt: string;
}

export interface SessionChanges {
  startsAt?: string;
  endsAt?: string;
  venue?: string;
  movedByHand?: boolean;
}

export type SaveClassResult =
  | { kind: 'saved' }
  | { kind: 'rejected'; reason: 'not-found' | 'over-capacity' };

export type CancelSessionResult =
  | { kind: 'cancelled'; bookings: number }
  | { kind: 'rejected'; reason: 'not-found' | 'already-cancelled' };

export type ChangeSessionResult =
  | { kind: 'changed'; session: SessionRecord; bookings: number }
  | { kind: 'rejected'; reason: 'not-found' | 'cancelled' };

export type AddSessionResult =
  | { kind: 'added'; session: SessionRecord }
  | { kind: 'rejected'; reason: 'not-found' | 'slot-taken' };

/** A new class record from a checked template. */
export function newClass(
  template: ClassTemplate,
  fields: { classId: string; coachId: string; currency: string; timeZone: string; now: string },
): ClassRecord {
  const { hour, minute } = template.startTime;
  return {
    classId: fields.classId,
    coachId: fields.coachId,
    name: template.name,
    level: template.level,
    venue: template.venue,
    capacity: template.capacity,
    price: { ...template.price, currency: fields.currency },
    weekday: template.weekday,
    startTime: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
    durationMinutes: template.durationMinutes,
    term: { start: formatLocalDate(template.term.start), end: formatLocalDate(template.term.end) },
    timeZone: fields.timeZone,
    active: true,
    createdAt: fields.now,
  };
}

/** The template a class record holds, to edit and plan against. */
export function templateOf(cls: ClassRecord): ClassTemplate {
  const [hour, minute] = cls.startTime.split(':').map(Number);
  const date = (d: string) => {
    const parsed = parseLocalDate(d);
    if (!parsed) throw new Error(`Class ${cls.classId} has a bad term date "${d}"`);
    return parsed;
  };
  return {
    name: cls.name,
    level: cls.level,
    venue: cls.venue,
    weekday: cls.weekday,
    startTime: { hour: hour ?? 0, minute: minute ?? 0 },
    durationMinutes: cls.durationMinutes,
    capacity: cls.capacity,
    price: { cents: cls.price.cents, per: cls.price.per },
    term: { start: date(cls.term.start), end: date(cls.term.end) },
  };
}

/** For local dev without a table, and tests. Sessions start with no bookings. */
export function memoryScheduleStore(): ScheduleStore {
  const classes = new Map<string, ClassRecord>();
  const sessions = new Map<string, SessionRecord[]>();
  const key = (tenantId: string, classId: string) => `${tenantId}#${classId}`;
  return {
    async createClass(tenantId, cls, generated) {
      const k = key(tenantId, cls.classId);
      if (classes.has(k)) throw new Error(`Class ${cls.classId} already exists`);
      classes.set(k, structuredClone(cls));
      sessions.set(
        k,
        generated.map((s) => ({
          sessionId: sessionIdOf(cls.classId, s.slot),
          classId: cls.classId,
          ...s,
          venue: cls.venue,
          capacity: cls.capacity,
          booked: 0,
          cancelled: false,
          oneOff: false,
          movedByHand: false,
        })),
      );
    },
    async listClasses(tenantId) {
      return [...classes.entries()]
        .filter(([k]) => k.startsWith(`${tenantId}#`))
        .map(([, c]) => structuredClone(c));
    },
    async getClass(tenantId, classId) {
      const cls = classes.get(key(tenantId, classId));
      if (!cls) return null;
      const list = sessions.get(key(tenantId, classId)) ?? [];
      return {
        class: structuredClone(cls),
        sessions: structuredClone(list).sort((a, b) => a.startsAt.localeCompare(b.startsAt)),
      };
    },
    async saveClass(tenantId, cls, sessionSlots) {
      const k = key(tenantId, cls.classId);
      if (!classes.has(k)) return { kind: 'rejected', reason: 'not-found' };
      const touched = (sessions.get(k) ?? []).filter((x) => sessionSlots.includes(x.slot));
      if (touched.some((x) => x.booked > cls.capacity)) {
        return { kind: 'rejected', reason: 'over-capacity' };
      }
      classes.set(k, structuredClone(cls));
      for (const x of touched) x.capacity = cls.capacity;
      return { kind: 'saved' };
    },
    async cancelSession(tenantId, classId, slot) {
      const s = sessions.get(key(tenantId, classId))?.find((x) => x.slot === slot);
      if (!s) return { kind: 'rejected', reason: 'not-found' };
      if (s.cancelled) return { kind: 'rejected', reason: 'already-cancelled' };
      s.cancelled = true;
      return { kind: 'cancelled', bookings: 0 };
    },
    async changeSession(tenantId, classId, slot, changes) {
      const s = sessions.get(key(tenantId, classId))?.find((x) => x.slot === slot);
      if (!s) return { kind: 'rejected', reason: 'not-found' };
      if (s.cancelled) return { kind: 'rejected', reason: 'cancelled' };
      const { startsAt, endsAt, venue, movedByHand } = changes;
      Object.assign(s, {
        ...(startsAt && { startsAt }),
        ...(endsAt && { endsAt }),
        ...(venue && { venue }),
        ...(movedByHand !== undefined && { movedByHand }),
      });
      return { kind: 'changed', session: structuredClone(s), bookings: 0 };
    },
    async addSession(tenantId, classId, times, opts) {
      const cls = classes.get(key(tenantId, classId));
      const list = sessions.get(key(tenantId, classId));
      if (!cls || !list) return { kind: 'rejected', reason: 'not-found' };
      if (list.some((x) => x.slot === times.startsAt)) {
        return { kind: 'rejected', reason: 'slot-taken' };
      }
      const session: SessionRecord = {
        sessionId: sessionIdOf(classId, times.startsAt),
        classId,
        slot: times.startsAt,
        startsAt: times.startsAt,
        endsAt: times.endsAt,
        venue: cls.venue,
        capacity: cls.capacity,
        booked: 0,
        cancelled: false,
        oneOff: opts.oneOff,
        movedByHand: false,
      };
      list.push(session);
      return { kind: 'added', session: structuredClone(session) };
    },
  };
}
