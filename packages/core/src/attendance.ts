import { MAX_CAPACITY } from './schedule';

/**
 * One attendance tick from the coach's phone. `at` is when it was ticked on the phone, not when
 * it reached the server: ticks made offline arrive late, and the newest tick per student wins.
 */
export interface AttendanceTick {
  userId: string;
  attended: boolean;
  at: string;
}

export type AttendanceTicksResult =
  | { kind: 'valid'; value: AttendanceTick[] }
  | { kind: 'invalid'; fields: string[] };

const isIso = (v: unknown): v is string =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

/**
 * The ticks to save for one session. A phone with a wrong clock can't block later corrections:
 * a tick dated in the future counts as made now. One tick per student; the newest wins.
 */
export function parseAttendanceTicks(input: unknown, now: Date): AttendanceTicksResult {
  const ticks = (input as { ticks?: unknown } | null)?.ticks;
  if (!Array.isArray(ticks) || ticks.length === 0 || ticks.length > MAX_CAPACITY) {
    return { kind: 'invalid', fields: ['ticks'] };
  }
  const latest = new Map<string, AttendanceTick>();
  for (const t of ticks as Array<Record<string, unknown>>) {
    if (
      typeof t?.userId !== 'string' ||
      t.userId === '' ||
      typeof t.attended !== 'boolean' ||
      !isIso(t.at)
    ) {
      return { kind: 'invalid', fields: ['ticks'] };
    }
    const at = new Date(Math.min(Date.parse(t.at), now.getTime())).toISOString();
    const tick = { userId: t.userId, attended: t.attended, at };
    const seen = latest.get(tick.userId);
    if (!seen || seen.at < tick.at) latest.set(tick.userId, tick);
  }
  return { kind: 'valid', value: [...latest.values()] };
}
