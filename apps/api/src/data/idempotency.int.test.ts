import { randomUUID } from 'node:crypto';
import { fixedClock } from '@racket-club/core';
import { definePlugin, HOOK_LEASE_MS, PluginRegistry } from '@racket-club/plugin-sdk';
import { createTestContext, makeEvent } from '@racket-club/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import { localNames } from '../local-aws';
import { createDb } from './client';
import { dynamoIdempotencyStore } from './idempotency';

const db = createDb(localNames.table);
// Far ahead: claims expire 7 days after this through the table's TTL, and the emulator sweeps
// expired items, so a date in the past would let a 'done' claim vanish mid-test.
const AT = '2099-12-01T00:00:00.000Z';

function counterPlugin(id: string) {
  const runs: string[] = [];
  const plugin = definePlugin({
    id,
    name: { en: id, vi: id },
    version: '0.1.0',
    requiresCore: '^0.1.0',
    hooks: {
      'booking.created': async (event) => {
        runs.push(event.id);
      },
    },
  });
  return { plugin, runs };
}

function setup() {
  const tenantId = `test-${randomUUID()}`;
  const clock = fixedClock(AT);
  const a = counterPlugin('xp');
  const b = counterPlugin('coins');
  const registry = new PluginRegistry([a.plugin, b.plugin], '0.1.0');
  registry.activate('xp');
  registry.activate('coins');
  const idempotency = dynamoIdempotencyStore(db, tenantId, clock);
  const dispatch = (event: ReturnType<typeof makeEvent>) =>
    registry.dispatch(event, (p) => createTestContext(p), idempotency);
  return { a, b, dispatch, tenantId, clock };
}

const booked = (id: string) =>
  makeEvent('booking.created', { bookingId: 'b1', sessionId: 's1', userId: 'u1' }, id);

describe('dynamoIdempotencyStore', () => {
  it('handles an event once however often it is delivered, in sequence or in parallel', async () => {
    const { a, b, dispatch } = setup();
    const event = booked(`evt-${randomUUID()}`);

    await dispatch(event);
    await dispatch(event); // SQS redelivery
    await Promise.all(Array.from({ length: 5 }, () => dispatch(event))); // concurrent workers

    expect(a.runs).toEqual([event.id]);
    expect(b.runs).toEqual([event.id]);
  });

  it('still handles a different event, and the same event id in another tenant', async () => {
    const first = setup();
    const id = `evt-${randomUUID()}`;
    await first.dispatch(booked(id));
    await first.dispatch(booked(`evt-${randomUUID()}`));
    expect(first.a.runs).toHaveLength(2);

    const other = setup();
    await other.dispatch(booked(id));
    expect(other.a.runs).toEqual([id]);
  });

  it('reruns a hook killed mid-run after its lease expires, to completion exactly once', async () => {
    const tenantId = `test-${randomUUID()}`;
    const clock = fixedClock(AT);
    let runs = 0;
    let completed = 0;
    const plugin = definePlugin({
      id: 'slow',
      name: { en: 'slow', vi: 'slow' },
      version: '0.1.0',
      requiresCore: '^0.1.0',
      hooks: {
        'booking.created': async () => {
          runs += 1;
          if (runs === 1) await new Promise(() => {}); // the Lambda is killed here
          completed += 1;
        },
      },
    });
    const registry = new PluginRegistry([plugin], '0.1.0');
    registry.activate('slow');
    const idempotency = dynamoIdempotencyStore(db, tenantId, clock);
    const dispatch = (event: ReturnType<typeof makeEvent>) =>
      registry.dispatch(event, (p) => createTestContext(p), idempotency);
    const event = booked(`evt-${randomUUID()}`);

    void dispatch(event); // never settles: the claim is left in-progress
    await expect.poll(() => runs).toBe(1);

    expect(await dispatch(event)).toEqual([
      { kind: 'in-progress', pluginId: 'slow', eventId: event.id },
    ]);

    clock.advance(HOOK_LEASE_MS + 1);
    const redeliveries = await Promise.all(Array.from({ length: 3 }, () => dispatch(event)));
    await dispatch(event);

    expect(redeliveries.filter((f) => f.length === 0).length).toBeGreaterThanOrEqual(1);
    expect(runs).toBe(2);
    expect(completed).toBe(1);
  });

  it('gives a failed hook back for the next delivery', async () => {
    const store = dynamoIdempotencyStore(db, `test-${randomUUID()}`, fixedClock(AT));
    expect(await store.claim('k')).toBe('claimed');
    await store.release('k');
    expect(await store.claim('k')).toBe('claimed');
    await store.complete('k');
    expect(await store.claim('k')).toBe('done');
  });

  it('writes claims that expire through TTL', async () => {
    const tenantId = `test-${randomUUID()}`;
    const store = dynamoIdempotencyStore(db, tenantId, fixedClock(AT));
    expect(await store.claim('k')).toBe('claimed');
    const { GetCommand } = await import('@aws-sdk/lib-dynamodb');
    const item = await db.client.send(
      new GetCommand({ TableName: db.table, Key: { pk: `T#${tenantId}#IDEMP#k`, sk: 'IDEMP' } }),
    );
    expect(item.Item?.expiresAt).toBe(Date.parse('2099-12-08T00:00:00.000Z') / 1000);
  });
});
