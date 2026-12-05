import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { flushTicks, pendingTicks, type QueuedTick, queueTick } from './attendance-outbox';

const store = new Map<string, string>();
globalThis.localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
} as Storage;

const tick = (userId: string, attended: boolean, at: string, slot = 's1'): QueuedTick => ({
  classId: 'c1',
  slot,
  userId,
  attended,
  at,
});

describe('attendance outbox', () => {
  beforeEach(() => store.clear());

  it('keeps the latest tick per student until the server has it', async () => {
    queueTick(tick('linh', true, 't1'));
    queueTick(tick('linh', false, 't2'));
    queueTick(tick('sam', true, 't1', 's2'));
    expect(pendingTicks()).toEqual([tick('linh', false, 't2'), tick('sam', true, 't1', 's2')]);

    const offline = () => Promise.reject(new TypeError('Failed to fetch'));
    await flushTicks(offline);
    expect(pendingTicks()).toHaveLength(2);

    const sent: string[] = [];
    await flushTicks(async (_c, slot, ticks) => void sent.push(`${slot}:${ticks.length}`));
    expect(sent).toEqual(['s1:1', 's2:1']);
    expect(pendingTicks()).toEqual([]);
  });

  it('keeps a tick made while its older one was being sent', async () => {
    queueTick(tick('linh', true, 't1'));
    await flushTicks(async () => queueTick(tick('linh', false, 't2')));
    expect(pendingTicks()).toEqual([tick('linh', false, 't2')]);
  });

  it('drops ticks the server refuses, keeps those it failed on', async () => {
    queueTick(tick('linh', true, 't1'));
    await flushTicks(() => Promise.reject(new ApiError(503, {})));
    await flushTicks(() => Promise.reject(new ApiError(429, {})));
    expect(pendingTicks()).toHaveLength(1);
    await flushTicks(() => Promise.reject(new ApiError(409, { error: 'cancelled' })));
    expect(pendingTicks()).toEqual([]);
  });

  it('still sends after a flush that found nothing to send', async () => {
    await flushTicks(async () => undefined);
    queueTick(tick('linh', true, 't1'));
    const sent: string[] = [];
    await flushTicks(async (_c, _s, ticks) => void sent.push(...ticks.map((t) => t.userId)));
    expect(sent).toEqual(['linh']);
  });

  it('runs one flush at a time and survives a corrupt store', async () => {
    queueTick(tick('linh', true, 't1'));
    let calls = 0;
    const send = async () => void calls++;
    await Promise.all([flushTicks(send), flushTicks(send)]);
    expect(calls).toBe(1);
    store.set('rc.attendanceOutbox', '{oops');
    expect(pendingTicks()).toEqual([]);
  });
});
