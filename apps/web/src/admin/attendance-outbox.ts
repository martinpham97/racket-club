import { ApiError } from '../api';

/** An attendance tick made on this phone and not yet confirmed by the server. */
export interface QueuedTick {
  classId: string;
  slot: string;
  userId: string;
  attended: boolean;
  /** When it was ticked here; the server keeps the newest tick, so a resend changes nothing. */
  at: string;
}

/** Sends one session's ticks; rejects with a TypeError (offline) or an ApiError. */
export type SendTicks = (classId: string, slot: string, ticks: QueuedTick[]) => Promise<unknown>;

const KEY = 'rc.attendanceOutbox';
const listeners = new Set<() => void>();
const same = (a: QueuedTick, b: QueuedTick) =>
  a.classId === b.classId && a.slot === b.slot && a.userId === b.userId;

/**
 * Every tick goes through this outbox, online or not: it is kept in localStorage first, so a tick
 * made with no reception (or a closed tab) is not lost, and removed only once the server has it.
 */
export function pendingTicks(): QueuedTick[] {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? (raw as QueuedTick[]) : [];
  } catch {
    return [];
  }
}

function save(ticks: QueuedTick[]) {
  localStorage.setItem(KEY, JSON.stringify(ticks));
  for (const notify of listeners) notify();
}

/** Keep a tick; it replaces an older one for the same student and session. */
export function queueTick(tick: QueuedTick) {
  save([...pendingTicks().filter((t) => !same(t, tick)), tick]);
}

export function onOutboxChange(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

let flushing: Promise<void> | null = null;

/**
 * Send what is waiting, one request per session. Ticks leave the outbox only when the server
 * answered for them, and only if they weren't ticked again meanwhile. A refusal (4xx: the
 * session was cancelled, say) can never succeed, so those ticks are dropped too; a network
 * failure or a server error keeps them for the next try. One flush at a time.
 */
export function flushTicks(send: SendTicks): Promise<void> {
  // Cleared in `finally` on the promise, which runs after this assignment: clearing it inside
  // the async function would run first when there is nothing to await, and leave it stuck.
  flushing ??= sendAll(send).finally(() => {
    flushing = null;
  });
  return flushing;
}

async function sendAll(send: SendTicks) {
  const bySession = new Map<string, QueuedTick[]>();
  for (const t of pendingTicks()) {
    const k = `${t.classId}
${t.slot}`;
    bySession.set(k, [...(bySession.get(k) ?? []), t]);
  }
  for (const ticks of bySession.values()) {
    const [first] = ticks as [QueuedTick];
    try {
      await send(first.classId, first.slot, ticks);
    } catch (err) {
      const refused =
        err instanceof ApiError &&
        err.status >= 400 &&
        err.status < 500 &&
        err.status !== 408 &&
        err.status !== 429;
      if (!refused) return;
    }
    save(pendingTicks().filter((p) => !ticks.some((t) => same(t, p) && t.at === p.at)));
  }
}
