import { describe, expect, it } from 'vitest';
import { parseAttendanceTicks } from './attendance';

const now = new Date('2026-12-07T08:00:00.000Z');
const tick = (userId: string, attended: boolean, at = '2026-12-07T07:10:00.000Z') => ({
  userId,
  attended,
  at,
});

describe('parseAttendanceTicks', () => {
  it('keeps the newest tick per student', () => {
    const result = parseAttendanceTicks(
      {
        ticks: [
          tick('linh', true, '2026-12-07T07:10:00.000Z'),
          tick('linh', false, '2026-12-07T07:12:00.000Z'),
          tick('linh', true, '2026-12-07T07:11:00.000Z'),
          tick('sam', true),
        ],
      },
      now,
    );
    expect(result).toEqual({
      kind: 'valid',
      value: [tick('linh', false, '2026-12-07T07:12:00.000Z'), tick('sam', true)],
    });
  });

  it('counts a tick from a phone clock running ahead as made now', () => {
    expect(
      parseAttendanceTicks({ ticks: [tick('linh', true, '2027-01-01T00:00:00.000Z')] }, now),
    ).toEqual({ kind: 'valid', value: [tick('linh', true, now.toISOString())] });
  });

  it.each([
    [null],
    [{}],
    [{ ticks: [] }],
    [{ ticks: Array.from({ length: 100 }, (_, i) => tick(`u${i}`, true)) }],
    [{ ticks: [{ userId: '', attended: true, at: now.toISOString() }] }],
    [{ ticks: [{ userId: 'linh', attended: 'yes', at: now.toISOString() }] }],
    [{ ticks: [{ userId: 'linh', attended: true, at: '7 Dec' }] }],
    [{ ticks: [{ userId: 'linh', attended: true, at: '2026-12-07T07:10:00Z' }] }],
    [{ ticks: [null] }],
  ])('refuses %j', (input) => {
    expect(parseAttendanceTicks(input, now)).toEqual({ kind: 'invalid', fields: ['ticks'] });
  });
});
