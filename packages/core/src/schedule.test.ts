import { describe, expect, it } from 'vitest';
import {
  type ClassTemplate,
  formatLocalDate,
  generateSessions,
  parseClassEdit,
  parseClassTemplate,
  parseLocalDate,
  parseSessionTime,
  sessionTimes,
} from './schedule';
import { toLocal } from './time';

const SYD = 'Australia/Sydney';

const form = (over: Record<string, unknown> = {}) => ({
  name: { en: 'Intermediate drills', vi: 'Bài tập trung cấp' },
  level: 'intermediate',
  venue: 'Sports Hall, Court 1-3',
  weekday: 1,
  startTime: '18:00',
  durationMinutes: 90,
  capacity: 12,
  price: { cents: 2500, per: 'session' },
  term: { start: '2027-03-22', end: '2027-04-19' },
  ...over,
});

const valid = (over: Record<string, unknown> = {}): ClassTemplate => {
  const r = parseClassTemplate(form(over));
  if (r.kind !== 'valid') throw new Error(`invalid: ${r.fields.join(', ')}`);
  return r.value;
};

describe('generateSessions', () => {
  it('keeps the local start time across the end of daylight saving', () => {
    // Sydney clocks go back at 03:00 on Sunday 4 April 2027 (UTC+11 to UTC+10).
    const sessions = generateSessions(valid(), SYD);
    expect(sessions.map((s) => s.startsAt)).toEqual([
      '2027-03-22T07:00:00.000Z',
      '2027-03-29T07:00:00.000Z',
      '2027-04-05T08:00:00.000Z',
      '2027-04-12T08:00:00.000Z',
      '2027-04-19T08:00:00.000Z',
    ]);
    for (const s of sessions) {
      const local = toLocal(new Date(s.startsAt), SYD);
      expect([local.weekday, local.hour, local.minute]).toEqual([1, 18, 0]);
      expect(Date.parse(s.endsAt) - Date.parse(s.startsAt)).toBe(90 * 60_000);
      expect(s.slot).toBe(s.startsAt);
    }
  });

  it('keeps the local start time when daylight saving starts', () => {
    // Clocks go forward at 02:00 on Sunday 4 October 2026 (UTC+10 to UTC+11).
    const t = valid({ term: { start: '2026-09-21', end: '2026-10-12' } });
    expect(generateSessions(t, SYD).map((s) => s.startsAt)).toEqual([
      '2026-09-21T08:00:00.000Z',
      '2026-09-28T08:00:00.000Z',
      '2026-10-05T07:00:00.000Z',
      '2026-10-12T07:00:00.000Z',
    ]);
  });

  it('starts on the first matching weekday and includes the last day of term', () => {
    // 2027-03-24 is a Wednesday; the first Monday is the 29th; the term ends on a Monday.
    const t = valid({ term: { start: '2027-03-24', end: '2027-04-12' } });
    expect(generateSessions(t, SYD)).toHaveLength(3);
    const sunday = valid({ weekday: 0, term: { start: '2027-03-28', end: '2027-03-28' } });
    expect(generateSessions(sunday, SYD)).toHaveLength(1);
  });

  it("uses the coach's timezone", () => {
    const t = valid({ term: { start: '2027-03-22', end: '2027-03-22' } });
    expect(generateSessions(t, 'Asia/Ho_Chi_Minh')[0]?.startsAt).toBe('2027-03-22T11:00:00.000Z');
  });
});

describe('parseClassTemplate', () => {
  it('accepts a full form and trims text', () => {
    expect(valid({ venue: '  Court 4  ' })).toMatchObject({
      name: { en: 'Intermediate drills', vi: 'Bài tập trung cấp' },
      venue: 'Court 4',
      startTime: { hour: 18, minute: 0 },
      term: { start: { year: 2027, month: 3, day: 22 }, end: { year: 2027, month: 4, day: 19 } },
    });
  });

  it('makes the Vietnamese name and the level optional', () => {
    expect(valid({ name: { en: 'Open play' }, level: '' })).toMatchObject({
      name: { en: 'Open play', vi: null },
      level: null,
    });
  });

  it.each([
    [{ name: { en: ' ' } }, ['name.en']],
    [{ name: { en: 'x', vi: 'y'.repeat(81) } }, ['name.vi']],
    [{ level: 'pro' }, ['level']],
    [{ venue: undefined }, ['venue']],
    [{ weekday: 7 }, ['weekday']],
    [{ startTime: '6pm' }, ['startTime']],
    [{ startTime: '24:00' }, ['startTime']],
    [{ durationMinutes: 10 }, ['durationMinutes']],
    [{ capacity: 0 }, ['capacity']],
    [{ capacity: 2.5 }, ['capacity']],
    [{ capacity: 100 }, ['capacity']],
    [{ price: { cents: 25.5, per: 'session' } }, ['price.cents']],
    [{ price: { cents: 2500, per: 'month' } }, ['price.per']],
    [{ term: { start: '2027-02-30', end: '2027-04-19' } }, ['term.start']],
    [{ term: { start: '2027-04-19', end: '2027-03-22' } }, ['term.end']],
    [{ term: { start: '2027-01-01', end: '2028-01-02' } }, ['term.end']],
    // A Tuesday-to-Sunday term has no Monday.
    [{ term: { start: '2027-03-23', end: '2027-03-28' } }, ['weekday']],
  ])('rejects %j', (over, fields) => {
    expect(parseClassTemplate(form(over))).toEqual({ kind: 'invalid', fields });
  });

  it('reports every missing field of an empty form', () => {
    const r = parseClassTemplate(null);
    expect(r.kind === 'invalid' && r.fields).toEqual([
      'name.en',
      'venue',
      'weekday',
      'startTime',
      'durationMinutes',
      'capacity',
      'price.cents',
      'price.per',
      'term.start',
      'term.end',
    ]);
  });
});

describe('parseClassEdit', () => {
  it('takes only the fields given', () => {
    expect(parseClassEdit({ price: { cents: 3000, per: 'term' } })).toEqual({
      kind: 'valid',
      value: { price: { cents: 3000, per: 'term' } },
    });
    expect(parseClassEdit({ name: { en: 'Squad', vi: '' }, level: null })).toEqual({
      kind: 'valid',
      value: { name: { en: 'Squad', vi: null }, level: null },
    });
  });

  it('refuses fields that would change sessions, bad values and empty edits', () => {
    expect(parseClassEdit({ venue: 'Court 9', capacity: 4, name: { en: 'x' } })).toEqual({
      kind: 'invalid',
      fields: ['venue', 'capacity'],
    });
    expect(parseClassEdit({ price: { cents: -1, per: 'session' } })).toEqual({
      kind: 'invalid',
      fields: ['price.cents'],
    });
    expect(parseClassEdit({})).toEqual({ kind: 'invalid', fields: ['name'] });
  });
});

describe('session times', () => {
  it('turns a local date and time into UTC start and end', () => {
    const date = { year: 2027, month: 4, day: 5 };
    expect(sessionTimes(date, { hour: 18, minute: 30 }, 90, SYD)).toEqual({
      startsAt: '2027-04-05T08:30:00.000Z',
      endsAt: '2027-04-05T10:00:00.000Z',
    });
  });

  it('parses the move or one-off form', () => {
    expect(parseSessionTime({ date: '2027-04-05', startTime: '07:15' })).toEqual({
      kind: 'valid',
      value: { date: { year: 2027, month: 4, day: 5 }, startTime: { hour: 7, minute: 15 } },
    });
    expect(parseSessionTime({ date: '5/4/2027' })).toEqual({
      kind: 'invalid',
      fields: ['date', 'startTime'],
    });
  });
});

describe('local dates', () => {
  it('parses real dates only and formats them back', () => {
    expect(parseLocalDate('2028-02-29')).toEqual({ year: 2028, month: 2, day: 29 });
    expect(parseLocalDate('2027-02-29')).toBeNull();
    expect(parseLocalDate('27-2-1')).toBeNull();
    expect(formatLocalDate({ year: 2027, month: 3, day: 5 })).toBe('2027-03-05');
  });
});
