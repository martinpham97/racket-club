import {
  type ClassEdit,
  type ClassTemplate,
  formatLocalDate,
  type GeneratedSession,
  type PricePer,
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
  /** The updated class, or null if there is none. */
  updateClass(tenantId: string, classId: string, changes: ClassEdit): Promise<ClassRecord | null>;
}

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

export function applyChanges(cls: ClassRecord, changes: ClassEdit): ClassRecord {
  return {
    ...cls,
    ...(changes.name && { name: changes.name }),
    ...(changes.level !== undefined && { level: changes.level }),
    ...(changes.price && { price: { ...cls.price, ...changes.price } }),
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
    async updateClass(tenantId, classId, changes) {
      const cls = classes.get(key(tenantId, classId));
      if (!cls) return null;
      const next = applyChanges(cls, changes);
      classes.set(key(tenantId, classId), next);
      return structuredClone(next);
    },
  };
}
