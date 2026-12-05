/**
 * Class templates and the sessions they generate (docs/design.md, "Classes, sessions and
 * bookings"). The coach thinks in wall-clock time where they coach; sessions are stored in UTC.
 */
import { SKILL_LEVELS, type SkillLevel } from './onboarding';
import { addDays, fromLocal, type LocalDate } from './time';

export type PricePer = 'session' | 'term';

export interface ClassTemplate {
  /** What the coach typed; `vi` is optional and falls back to `en`. */
  name: { en: string; vi: string | null };
  level: SkillLevel | null;
  venue: string;
  /** 0 is Sunday, as `toLocal` reports it. */
  weekday: number;
  startTime: { hour: number; minute: number };
  durationMinutes: number;
  capacity: number;
  /** In the deployment's currency. */
  price: { cents: number; per: PricePer };
  /** Inclusive local dates. */
  term: { start: LocalDate; end: LocalDate };
}

export type ClassTemplateResult =
  | { kind: 'valid'; value: ClassTemplate }
  | { kind: 'invalid'; fields: string[] };

/** A term may run at most a year, so a class and all its sessions fit one transaction. */
export const MAX_TERM_DAYS = 366;
/**
 * Cancelling or moving a session changes it and every booking in one transaction (DynamoDB
 * takes 100 items), so a session holds at most 99 students. A badminton session never nears it.
 */
export const MAX_CAPACITY = 99;

const text = (v: unknown, max: number) =>
  typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max ? v.trim() : null;

const int = (v: unknown, min: number, max: number) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : null;

/** `HH:MM`, 24-hour. */
const time = (v: unknown) => {
  const m = typeof v === 'string' ? /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v) : null;
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
};

/** `YYYY-MM-DD`, a real calendar date. */
export function parseLocalDate(v: unknown): LocalDate | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) return null;
  const date = { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day));
  return d.getUTCMonth() + 1 === date.month && d.getUTCDate() === date.day ? date : null;
}

export const formatLocalDate = (d: LocalDate) =>
  `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}`;

const dayNumber = (d: LocalDate) => Date.UTC(d.year, d.month - 1, d.day) / 86_400_000;
const weekdayOf = (d: LocalDate) => new Date(Date.UTC(d.year, d.month - 1, d.day)).getUTCDay();

/** Collects the paths of fields that failed, so every problem is reported at once. */
class Fields {
  readonly failed: string[] = [];
  need<T>(path: string, v: T | null): T {
    if (v === null) this.failed.push(path);
    return v as T;
  }
}

const blank = (v: unknown) => v === undefined || v === null || v === '';

function nameField(v: unknown, f: Fields): ClassTemplate['name'] {
  const name = (v ?? {}) as Record<string, unknown>;
  return {
    en: f.need('name.en', text(name.en, 80)),
    vi: blank(name.vi) ? null : f.need('name.vi', text(name.vi, 80)),
  };
}

function levelField(v: unknown, f: Fields): SkillLevel | null {
  if (blank(v)) return null;
  return f.need('level', SKILL_LEVELS.includes(v as SkillLevel) ? (v as SkillLevel) : null);
}

function priceField(v: unknown, f: Fields): ClassTemplate['price'] {
  const price = (v ?? {}) as Record<string, unknown>;
  return {
    cents: f.need('price.cents', int(price.cents, 0, 1_000_000)),
    per: f.need('price.per', price.per === 'session' || price.per === 'term' ? price.per : null),
  };
}

/**
 * Check what the coach submitted on the Schedule form. Field paths that failed come back for
 * the UI to turn into messages, e.g. `term.end`.
 */
export function parseClassTemplate(input: unknown): ClassTemplateResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const term = (i.term ?? {}) as Record<string, unknown>;
  const f = new Fields();
  const value: ClassTemplate = {
    name: nameField(i.name, f),
    level: levelField(i.level, f),
    venue: f.need('venue', text(i.venue, 120)),
    weekday: f.need('weekday', int(i.weekday, 0, 6)),
    startTime: f.need('startTime', time(i.startTime)),
    durationMinutes: f.need('durationMinutes', int(i.durationMinutes, 15, 480)),
    capacity: f.need('capacity', int(i.capacity, 1, MAX_CAPACITY)),
    price: priceField(i.price, f),
    term: {
      start: f.need('term.start', parseLocalDate(term.start)),
      end: f.need('term.end', parseLocalDate(term.end)),
    },
  };
  if (value.term.start && value.term.end) {
    const days = dayNumber(value.term.end) - dayNumber(value.term.start);
    if (days < 0 || days >= MAX_TERM_DAYS) f.failed.push('term.end');
    else if (value.weekday !== null && classDates(value).length === 0) f.failed.push('weekday');
  }
  return f.failed.length ? { kind: 'invalid', fields: f.failed } : { kind: 'valid', value };
}

/** The parts of a class an edit can change without touching its sessions. */
export type ClassEdit = Partial<Pick<ClassTemplate, 'name' | 'level' | 'price'>>;

export type ClassEditResult =
  | { kind: 'valid'; value: ClassEdit }
  | { kind: 'invalid'; fields: string[] };

const EDITABLE = ['name', 'level', 'price'] as const;

/**
 * Check an edit to a class. Only the fields given change. Fields that would change its
 * sessions (venue, capacity, day, time, term) are refused here: they go with moving sessions.
 */
export function parseClassEdit(input: unknown): ClassEditResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const f = new Fields();
  for (const k of Object.keys(i)) {
    if (!(EDITABLE as readonly string[]).includes(k)) f.failed.push(k);
  }
  const value: ClassEdit = {};
  if ('name' in i) value.name = nameField(i.name, f);
  if ('level' in i) value.level = levelField(i.level, f);
  if ('price' in i) value.price = priceField(i.price, f);
  if (f.failed.length === 0 && Object.keys(value).length === 0) f.failed.push('name');
  return f.failed.length ? { kind: 'invalid', fields: f.failed } : { kind: 'valid', value };
}

/** Every date in the term that falls on the class's weekday. */
function classDates(t: Pick<ClassTemplate, 'weekday' | 'term'>): LocalDate[] {
  const dates: LocalDate[] = [];
  let d = addDays(t.term.start, (t.weekday - weekdayOf(t.term.start) + 7) % 7);
  while (dayNumber(d) <= dayNumber(t.term.end)) {
    dates.push(d);
    d = addDays(d, 7);
  }
  return dates;
}

export interface GeneratedSession {
  /** The start the session was scheduled for: its identity, kept when it is moved. */
  slot: string;
  startsAt: string;
  endsAt: string;
}

/**
 * The sessions of a term, at the class's wall-clock time in `timeZone` on every date, so a
 * 6 pm class stays at 6 pm when daylight saving starts or ends. Times are UTC ISO strings.
 * A start inside the hour skipped when clocks go forward lands an hour later (see fromLocal).
 */
export function generateSessions(
  t: Pick<ClassTemplate, 'weekday' | 'term' | 'startTime' | 'durationMinutes'>,
  timeZone: string,
): GeneratedSession[] {
  return classDates(t).map((date) => {
    const times = sessionTimes(date, t.startTime, t.durationMinutes, timeZone);
    return { slot: times.startsAt, ...times };
  });
}

/** A session's UTC start and end from a wall-clock date and time in `timeZone`. */
export function sessionTimes(
  date: LocalDate,
  startTime: { hour: number; minute: number },
  durationMinutes: number,
  timeZone: string,
): { startsAt: string; endsAt: string } {
  const start = fromLocal({ ...date, ...startTime }, timeZone);
  return {
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + durationMinutes * 60_000).toISOString(),
  };
}

export interface SessionTimeInput {
  date: LocalDate;
  startTime: { hour: number; minute: number };
}

export type SessionTimeResult =
  | { kind: 'valid'; value: SessionTimeInput }
  | { kind: 'invalid'; fields: string[] };

/** The date and time the coach picks when moving a session or adding a one-off. */
export function parseSessionTime(input: unknown): SessionTimeResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const f = new Fields();
  const value = {
    date: f.need('date', parseLocalDate(i.date)),
    startTime: f.need('startTime', time(i.startTime)),
  };
  return f.failed.length ? { kind: 'invalid', fields: f.failed } : { kind: 'valid', value };
}
