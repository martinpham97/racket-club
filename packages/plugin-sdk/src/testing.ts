/**
 * Test helpers for plugin authors: `import { createTestContext } from '@racket-club/plugin-sdk/testing'`.
 */
import { type Clock, type DomainEvent, fixedClock } from '@racket-club/core';
import { describe, expect, it } from 'vitest';
import { HOOK_LEASE_MS, type IdempotencyStore } from './registry';
import { checkWrites } from './store';
import type {
  OutboundMessage,
  Permission,
  PluginContext,
  PluginDefinition,
  PluginStore,
  StoreWrite,
  TransactResult,
} from './types';

export interface TestContext<S> extends PluginContext<S> {
  sent: Array<{ userId: string; message: OutboundMessage }>;
  emitted: Array<{ name: string; payload: unknown }>;
  data: Map<string, unknown>;
}

export function createTestContext<S>(
  plugin: Pick<PluginDefinition<S>, 'id' | 'permissions' | 'settings'>,
  opts: { settings?: unknown; now?: string; tenantId?: string } = {},
): TestContext<S> {
  const data = new Map<string, unknown>();
  const sent: TestContext<S>['sent'] = [];
  const emitted: TestContext<S>['emitted'] = [];
  const perms = new Set<Permission>(plugin.permissions ?? []);
  const need = (p: Permission) => {
    if (!perms.has(p)) throw new Error(`Plugin "${plugin.id}" is missing permission "${p}"`);
  };
  const settings = (plugin.settings ? plugin.settings.parse(opts.settings ?? {}) : {}) as S;

  return {
    pluginId: plugin.id,
    tenantId: opts.tenantId ?? 'default',
    settings,
    clock: fixedClock(opts.now ?? '2026-12-01T00:00:00.000Z'),
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: memoryPluginStore(data),
    notify: async (userId, message) => {
      need('notifications:send');
      sent.push({ userId, message });
    },
    emit: async (name, payload) => {
      need('events:emit');
      emitted.push({ name, payload });
    },
    sent,
    emitted,
    data,
  };
}

/**
 * `ctx.store` in memory, with the DynamoDB store's semantics (both pass
 * `describePluginStoreContract`). Values are copied in and out, as a database would.
 */
export function memoryPluginStore(data = new Map<string, unknown>()): PluginStore {
  const checkKey = (key: string) => {
    if (!key) throw new Error('Plugin store keys must not be empty');
  };
  return {
    get: async <T>(key: string) => {
      checkKey(key);
      return structuredClone(data.get(key)) as T | undefined;
    },
    put: async (key, value, opts) => {
      checkKey(key);
      if (opts?.ifNotExists && data.has(key)) return 'exists';
      data.set(key, structuredClone(value));
      return 'written';
    },
    delete: async (key) => {
      checkKey(key);
      data.delete(key);
    },
    query: async <T>(prefix: string) =>
      [...data.keys()]
        .filter((key) => key.startsWith(prefix))
        .sort()
        .map((key) => ({ key, value: structuredClone(data.get(key)) as T })),
    // No await between checking and writing, so concurrent calls can't interleave.
    transact: async (writes) => {
      checkWrites(writes);
      const next = new Map<string, unknown>();
      for (const [index, w] of writes.entries()) {
        if (w.kind === 'put') {
          if (w.ifNotExists && data.has(w.key))
            return { kind: 'rejected', index, reason: 'exists' };
          next.set(w.key, structuredClone(w.value));
        } else {
          const current = data.get(w.key) ?? 0;
          if (typeof current !== 'number') throw new Error(`"${w.key}" is not a number`);
          if (w.min !== undefined && current + w.by < w.min) {
            return { kind: 'rejected', index, reason: 'below-min' };
          }
          next.set(w.key, current + w.by);
        }
      }
      for (const [key, value] of next) data.set(key, value);
      return { kind: 'committed' };
    },
  };
}

/**
 * The behaviour every `PluginStore` must have. Run it against each implementation:
 * `describePluginStoreContract('memory', () => memoryPluginStore())`.
 */
export function describePluginStoreContract(name: string, makeStore: () => PluginStore): void {
  describe(`PluginStore contract: ${name}`, () => {
    it('stores, returns and deletes JSON values', async () => {
      const store = makeStore();
      const order = { id: 'o1', tension: 25, strings: ['BG65'], paid: false };
      expect(await store.put('order#o1', order)).toBe('written');
      expect(await store.get('order#o1')).toEqual(order);
      await store.delete('order#o1');
      expect(await store.get('order#o1')).toBeUndefined();
      await expect(store.get('')).rejects.toThrow();
    });

    it('puts with ifNotExists only once', async () => {
      const store = makeStore();
      expect(await store.put('k', 1, { ifNotExists: true })).toBe('written');
      expect(await store.put('k', 2, { ifNotExists: true })).toBe('exists');
      expect(await store.get('k')).toBe(1);
      expect(await store.put('k', 3)).toBe('written');
      expect(await store.get('k')).toBe(3);
    });

    it('queries by key prefix, in key order', async () => {
      const store = makeStore();
      await store.put('ledger#u1#b', 'b');
      await store.put('ledger#u1#a', 'a');
      await store.put('ledger#u10#a', 'other student');
      await store.put('xp#u1', 5);
      expect(await store.query('ledger#u1#')).toEqual([
        { key: 'ledger#u1#a', value: 'a' },
        { key: 'ledger#u1#b', value: 'b' },
      ]);
      expect(await store.query('nothing#')).toEqual([]);
      expect((await store.query('')).map((r) => r.key)).toEqual([
        'ledger#u1#a',
        'ledger#u1#b',
        'ledger#u10#a',
        'xp#u1',
      ]);
    });

    it('commits all writes of a transaction, or none', async () => {
      const store = makeStore();
      const award = (id: string): StoreWrite[] => [
        { kind: 'put', key: `entry#${id}`, value: { id }, ifNotExists: true },
        { kind: 'add', key: 'coins', by: 5 },
      ];
      expect(await store.transact(award('e1'))).toEqual({ kind: 'committed' });
      expect(await store.transact(award('e1'))).toEqual<TransactResult>({
        kind: 'rejected',
        index: 0,
        reason: 'exists',
      });
      expect(await store.get('coins')).toBe(5);
      expect(await store.get('entry#e1')).toEqual({ id: 'e1' });
    });

    it('refuses an add that would go below min, and writes nothing', async () => {
      const store = makeStore();
      await store.transact([{ kind: 'add', key: 'coins', by: 10 }]);
      const buy = (price: number): StoreWrite[] => [
        { kind: 'put', key: `bought#${price}`, value: price, ifNotExists: true },
        { kind: 'add', key: 'coins', by: -price, min: 0 },
      ];
      expect(await store.transact(buy(11))).toEqual<TransactResult>({
        kind: 'rejected',
        index: 1,
        reason: 'below-min',
      });
      expect(await store.get('bought#11')).toBeUndefined();
      expect(await store.transact(buy(10))).toEqual({ kind: 'committed' });
      expect(await store.get('coins')).toBe(0);
      // A missing counter counts as 0.
      expect(await store.transact([{ kind: 'add', key: 'other', by: -1, min: 0 }])).toMatchObject({
        kind: 'rejected',
        reason: 'below-min',
      });
      expect(await store.get('other')).toBeUndefined();
    });

    it('lands every one of 20 parallel transactions on one counter', async () => {
      const store = makeStore();
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          store.transact([
            { kind: 'put', key: `entry#${i}`, value: i, ifNotExists: true },
            { kind: 'add', key: 'xp', by: 3 },
          ]),
        ),
      );
      expect(results.every((r) => r.kind === 'committed')).toBe(true);
      expect(await store.get('xp')).toBe(60);
      expect(await store.query('entry#')).toHaveLength(20);
    });

    it('refuses an empty transaction and one that names a key twice', async () => {
      const store = makeStore();
      await expect(store.transact([])).rejects.toThrow();
      await expect(
        store.transact([
          { kind: 'add', key: 'xp', by: 1 },
          { kind: 'add', key: 'xp', by: 1 },
        ]),
      ).rejects.toThrow();
      expect(await store.get('xp')).toBeUndefined();
    });
  });
}

let seq = 0;
export function makeEvent<P>(name: string, payload: P, id?: string): DomainEvent<string, P> {
  seq += 1;
  return {
    id: id ?? `evt-${seq}`,
    name,
    tenantId: 'default',
    occurredAt: '2026-12-01T00:00:00.000Z',
    payload,
  };
}

/** Same contract as the DynamoDB store. Advance `clock` past `HOOK_LEASE_MS` to expire a lease. */
export function memoryIdempotencyStore(
  clock: Clock = fixedClock('2026-12-01T00:00:00.000Z'),
): IdempotencyStore {
  const claims = new Map<
    string,
    { status: 'done' } | { status: 'in-progress'; leaseUntil: number }
  >();
  return {
    claim: async (key) => {
      const now = clock.now().getTime();
      const held = claims.get(key);
      if (held?.status === 'done') return 'done';
      if (held && held.leaseUntil > now) return 'in-progress';
      claims.set(key, { status: 'in-progress', leaseUntil: now + HOOK_LEASE_MS });
      return 'claimed';
    },
    complete: async (key) => {
      claims.set(key, { status: 'done' });
    },
    release: async (key) => {
      claims.delete(key);
    },
  };
}
