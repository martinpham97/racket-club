import { describe, expect, it } from 'vitest';
import {
  type ClassTemplate,
  classForm,
  type ExistingSession,
  formatLocalDate,
  generateSessions,
  parseClassEdit,
  parseClassTemplate,
  parseLocalDate,
  parseSessionTime,
  planSchedule,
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
    [{ term: { start: '2027-01-04', end: '2027-07-05' } }, ['term.end']], // 26 weeks and a day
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
  it('replaces only the fields given and checks the whole result', () => {
    const r = parseClassEdit({ startTime: '19:30', price: { cents: 3000, per: 'term' } }, valid());
    expect(r).toMatchObject({
      kind: 'valid',
      value: {
        name: { en: 'Intermediate drills' },
        startTime: { hour: 19, minute: 30 },
        price: { cents: 3000, per: 'term' },
        term: { end: { year: 2027, month: 4, day: 19 } },
      },
    });
  });

  it('refuses unknown fields, empty edits and invalid results', () => {
    expect(parseClassEdit({ colour: 'red', venue: 'x' }, valid())).toEqual({
      kind: 'invalid',
      fields: ['colour'],
    });
    expect(parseClassEdit({}, valid())).toEqual({ kind: 'invalid', fields: ['name'] });
    expect(parseClassEdit({ capacity: 0 }, valid())).toEqual({
      kind: 'invalid',
      fields: ['capacity'],
    });
  });

  it('round-trips a template through its form', () => {
    const t = valid();
    expect(parseClassTemplate(classForm(t))).toEqual({ kind: 'valid', value: t });
  });
});

describe('planSchedule', () => {
  // Mondays 6 pm, 22 March to 19 April 2027; Sydney leaves daylight saving on 4 April.
  const t = valid();
  const now = new Date('2027-03-25T00:00:00.000Z'); // after the first session
  const existing = (template: ClassTemplate = t): ExistingSession[] =>
    generateSessions(template, SYD).map((g) => ({
      ...g,
      venue: template.venue,
      cancelled: false,
      oneOff: false,
      movedByHand: false,
    }));
  const edit = (over: Record<string, unknown>) => {
    const r = parseClassEdit(over, t);
    if (r.kind !== 'valid') throw new Error(r.fields.join());
    return r.value;
  };
  const nothing = { updates: [], adds: [], cancels: [] };
  // The second session (29 March), moved by hand to Tuesday 7 pm.
  const withHandMove = () =>
    existing().map((s, i) =>
      i === 1
        ? {
            ...s,
            startsAt: '2027-03-30T08:00:00.000Z',
            endsAt: '2027-03-30T09:30:00.000Z',
            movedByHand: true,
          }
        : s,
    );

  it('has nothing to do when the sessions match the template', () => {
    expect(planSchedule(t, existing(), SYD, now)).toEqual(nothing);
  });

  it('moves upcoming sessions to a new time, keeping it local across daylight saving', () => {
    const plan = planSchedule(edit({ startTime: '19:30' }), existing(), SYD, now);
    expect(plan.updates.map((u) => [u.slot, u.startsAt])).toEqual([
      ['2027-03-29T07:00:00.000Z', '2027-03-29T08:30:00.000Z'],
      ['2027-04-05T08:00:00.000Z', '2027-04-05T09:30:00.000Z'],
      ['2027-04-12T08:00:00.000Z', '2027-04-12T09:30:00.000Z'],
      ['2027-04-19T08:00:00.000Z', '2027-04-19T09:30:00.000Z'],
    ]);
    expect([plan.adds, plan.cancels]).toEqual([[], []]); // 22 March has passed: left alone
  });

  it('moves each session to the new weekday in its own week', () => {
    const plan = planSchedule(edit({ weekday: 3 }), existing(), SYD, now);
    expect(plan.updates.map((u) => toLocal(new Date(u.startsAt), SYD).day)).toEqual([31, 7, 14]);
    // The term ends on Monday 19 April, so that week's Wednesday is outside it.
    expect(plan.cancels).toEqual(['2027-04-19T08:00:00.000Z']);
  });

  it('keeps a hand-moved session where the coach put it, unless told to override', () => {
    const later = edit({ startTime: '19:30' });
    const kept = planSchedule(later, withHandMove(), SYD, now);
    expect(kept.updates.map((u) => u.slot)).not.toContain('2027-03-29T07:00:00.000Z');
    expect(kept.updates).toHaveLength(3);

    const overridden = planSchedule(later, withHandMove(), SYD, now, { overrideMoved: true });
    expect(overridden.updates[0]).toEqual({
      slot: '2027-03-29T07:00:00.000Z',
      startsAt: '2027-03-29T08:30:00.000Z',
      endsAt: '2027-03-29T10:00:00.000Z',
      venue: t.venue,
      movedByHand: false,
    });
    // Even with no other change, overriding puts it back on the class's time.
    expect(planSchedule(t, withHandMove(), SYD, now, { overrideMoved: true }).updates).toEqual([
      {
        slot: '2027-03-29T07:00:00.000Z',
        startsAt: '2027-03-29T07:00:00.000Z',
        endsAt: '2027-03-29T08:30:00.000Z',
        venue: t.venue,
        movedByHand: false,
      },
    ]);
  });

  it('cancels a hand-moved session the term no longer covers', () => {
    // The term now ends on Monday 29 March; the hand-moved session is on Tuesday the 30th.
    const plan = planSchedule(
      edit({ term: { start: '2027-03-22', end: '2027-03-29' } }),
      withHandMove(),
      SYD,
      now,
    );
    expect(plan.cancels).toEqual([
      '2027-03-29T07:00:00.000Z',
      '2027-04-05T08:00:00.000Z',
      '2027-04-12T08:00:00.000Z',
      '2027-04-19T08:00:00.000Z',
    ]);
  });

  it('gives every upcoming session a new venue, keeping hand-moved and one-off times', () => {
    const sessions = withHandMove();
    sessions.push({
      slot: '2027-04-10T23:00:00.000Z',
      startsAt: '2027-04-10T23:00:00.000Z',
      endsAt: '2027-04-11T00:30:00.000Z',
      venue: t.venue,
      cancelled: false,
      oneOff: true,
      movedByHand: false,
    });
    const plan = planSchedule(edit({ venue: 'Court 9' }), sessions, SYD, now);
    expect(plan.updates.map((u) => [u.startsAt, u.venue]).sort()).toEqual([
      ['2027-03-30T08:00:00.000Z', 'Court 9'], // hand-moved: same time
      ['2027-04-05T08:00:00.000Z', 'Court 9'],
      ['2027-04-10T23:00:00.000Z', 'Court 9'], // one-off: same time
      ['2027-04-12T08:00:00.000Z', 'Court 9'],
      ['2027-04-19T08:00:00.000Z', 'Court 9'],
    ]);
    expect(plan.updates.every((u) => !('movedByHand' in u))).toBe(true);
  });

  it('adds sessions when the term grows and cancels them when it shrinks', () => {
    const longer = planSchedule(
      edit({ term: { start: '2027-03-22', end: '2027-05-03' } }),
      existing(),
      SYD,
      now,
    );
    expect(longer.adds.map((a) => a.startsAt)).toEqual([
      '2027-04-26T08:00:00.000Z',
      '2027-05-03T08:00:00.000Z',
    ]);
    const shorter = planSchedule(
      edit({ term: { start: '2027-03-22', end: '2027-04-06' } }),
      existing(),
      SYD,
      now,
    );
    expect(shorter.cancels).toEqual(['2027-04-12T08:00:00.000Z', '2027-04-19T08:00:00.000Z']);
  });

  it('leaves cancelled sessions alone and does not re-add their dates', () => {
    const sessions = existing().map((s, i) => (i === 2 ? { ...s, cancelled: true } : s));
    const plan = planSchedule(edit({ startTime: '19:30' }), sessions, SYD, now);
    expect(plan.updates.map((u) => u.slot)).toEqual([
      '2027-03-29T07:00:00.000Z',
      '2027-04-12T08:00:00.000Z',
      '2027-04-19T08:00:00.000Z',
    ]);
    expect(plan.adds).toEqual([]);
  });

  it('cancels a session whose new day has already passed', () => {
    // Monday 5 April, 10 am in Sydney; moving the class to Sundays puts this week's on the 4th.
    const plan = planSchedule(
      edit({ weekday: 0 }),
      existing(),
      SYD,
      new Date('2027-04-05T00:00:00.000Z'),
    );
    expect(plan.cancels).toEqual(['2027-04-05T08:00:00.000Z']);
    expect(plan.adds).toEqual([]);
  });

  it.each([false, true])('has nothing left to do once its plan is applied (override %s)', (o) => {
    const next = edit({
      weekday: 3,
      startTime: '07:15',
      venue: 'Court 9',
      term: { start: '2027-03-22', end: '2027-05-10' },
    });
    const sessions = withHandMove();
    const plan = planSchedule(next, sessions, SYD, now, { overrideMoved: o });
    const applied = sessions.map((s) => {
      const u = plan.updates.find((x) => x.slot === s.slot);
      return {
        ...s,
        ...(u && { startsAt: u.startsAt, endsAt: u.endsAt, venue: u.venue }),
        ...(u?.movedByHand === false && { movedByHand: false }),
        cancelled: s.cancelled || plan.cancels.includes(s.slot),
      };
    });
    applied.push(
      ...plan.adds.map((a) => ({
        ...a,
        venue: next.venue,
        cancelled: false,
        oneOff: false,
        movedByHand: false,
      })),
    );
    expect(plan.updates.length + plan.adds.length).toBeGreaterThan(0);
    expect(planSchedule(next, applied, SYD, now, { overrideMoved: o })).toEqual(nothing);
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
