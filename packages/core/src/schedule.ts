/**
 * Class templates and the sessions they generate (docs/design.md, "Classes, sessions and
 * bookings"). The coach thinks in wall-clock time where they coach; sessions are stored in UTC.
 */
import { SKILL_LEVELS, type SkillLevel } from './onboarding';
import { addDays, fromLocal, type LocalDate, toLocal } from './time';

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

/**
 * A term may run at most 26 weeks: booking a whole term takes two writes per session in one
 * transaction (DynamoDB takes 100), so even with one-offs added it fits.
 */
export const MAX_TERM_DAYS = 26 * 7;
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

/** The form a template was made from: what the Schedule screen shows and sends back. */
export function classForm(t: ClassTemplate) {
  const hhmm = (n: number) => String(n).padStart(2, '0');
  return {
    name: t.name,
    level: t.level,
    venue: t.venue,
    weekday: t.weekday,
    startTime: `${hhmm(t.startTime.hour)}:${hhmm(t.startTime.minute)}`,
    durationMinutes: t.durationMinutes,
    capacity: t.capacity,
    price: t.price,
    term: { start: formatLocalDate(t.term.start), end: formatLocalDate(t.term.end) },
  };
}

const FORM_FIELDS: ReadonlyArray<keyof ReturnType<typeof classForm>> = [
  'name',
  'level',
  'venue',
  'weekday',
  'startTime',
  'durationMinutes',
  'capacity',
  'price',
  'term',
];

/**
 * Check an edit to a class: the fields given replace the current ones and the result must be a
 * valid template, by the same rules as a new class. Unknown fields and an empty edit fail.
 */
export function parseClassEdit(input: unknown, current: ClassTemplate): ClassTemplateResult {
  const i = (input ?? {}) as Record<string, unknown>;
  const unknown = Object.keys(i).filter((k) => !(FORM_FIELDS as readonly string[]).includes(k));
  if (unknown.length) return { kind: 'invalid', fields: unknown };
  if (Object.keys(i).length === 0) return { kind: 'invalid', fields: ['name'] };
  return parseClassTemplate({ ...classForm(current), ...i });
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

export interface ExistingSession {
  slot: string;
  startsAt: string;
  endsAt: string;
  venue: string;
  cancelled: boolean;
  /** Added by hand, not generated from the template: its times are its own. */
  oneOff: boolean;
  /** Moved on its own by the coach: a class-wide time or day change keeps its times. */
  movedByHand: boolean;
}

export interface SessionUpdate {
  slot: string;
  startsAt: string;
  endsAt: string;
  venue: string;
  /** Present (false) when the update puts a hand-moved session back on the class's times. */
  movedByHand?: false;
}

export interface SchedulePlan {
  /** Sessions to give new times or a new venue (their bookings follow; students are told). */
  updates: SessionUpdate[];
  /** New regular sessions for dates the term now covers. */
  adds: GeneratedSession[];
  /** Slots of sessions the template no longer has (their students are told). */
  cancels: string[];
}

/**
 * What it takes to bring a class's upcoming sessions in line with its template.
 *
 * - A regular session stays in its week: it goes to the template's weekday and time in the
 *   week of its slot, so a Monday class moved to Wednesday keeps one session a week.
 * - A session the coach moved by hand keeps its times unless `overrideMoved` is set, which puts
 *   it back on the class's times and clears the mark. It still leaves when the term no longer
 *   covers its date.
 * - Every upcoming session, one-offs included, takes the class's venue.
 * - Past and cancelled sessions are left alone; one-offs keep their times.
 *
 * The plan depends only on the template and the sessions as they are, so planning again after
 * it is applied gives nothing to do, and running a half-done plan again finishes it.
 */
export function planSchedule(
  t: ClassTemplate,
  sessions: ExistingSession[],
  timeZone: string,
  now: Date,
  opts: { overrideMoved?: boolean } = {},
): SchedulePlan {
  const nowMs = now.getTime();
  const inTerm = (d: LocalDate) =>
    dayNumber(d) >= dayNumber(t.term.start) && dayNumber(d) <= dayNumber(t.term.end);
  const localDate = (iso: string) => {
    const { year, month, day } = toLocal(new Date(iso), timeZone);
    return { year, month, day };
  };
  const targetDate = (slot: string) => {
    const { weekday } = toLocal(new Date(slot), timeZone);
    return addDays(localDate(slot), t.weekday - weekday);
  };
  const timesOn = (d: LocalDate) => sessionTimes(d, t.startTime, t.durationMinutes, timeZone);

  const plan: SchedulePlan = { updates: [], adds: [], cancels: [] };
  const covered = new Set<number>();
  for (const s of sessions) {
    if (!s.oneOff) covered.add(dayNumber(targetDate(s.slot)));
    if (s.cancelled || Date.parse(s.startsAt) <= nowMs) continue;
    const keepTimes = s.oneOff || (s.movedByHand && !opts.overrideMoved);
    if (keepTimes) {
      if (!s.oneOff && !inTerm(localDate(s.startsAt))) plan.cancels.push(s.slot);
      else if (s.venue !== t.venue) {
        plan.updates.push({ slot: s.slot, startsAt: s.startsAt, endsAt: s.endsAt, venue: t.venue });
      }
      continue;
    }
    const date = targetDate(s.slot);
    const times = timesOn(date);
    if (!inTerm(date) || Date.parse(times.startsAt) <= nowMs) {
      plan.cancels.push(s.slot);
    } else if (
      times.startsAt !== s.startsAt ||
      times.endsAt !== s.endsAt ||
      s.venue !== t.venue ||
      s.movedByHand
    ) {
      plan.updates.push({
        slot: s.slot,
        ...times,
        venue: t.venue,
        ...(s.movedByHand && { movedByHand: false as const }),
      });
    }
  }
  const slots = new Set(sessions.map((s) => s.slot));
  for (const date of classDates(t)) {
    if (covered.has(dayNumber(date))) continue;
    const times = timesOn(date);
    if (Date.parse(times.startsAt) <= nowMs || slots.has(times.startsAt)) continue;
    plan.adds.push({ slot: times.startsAt, ...times });
  }
  return plan;
}
