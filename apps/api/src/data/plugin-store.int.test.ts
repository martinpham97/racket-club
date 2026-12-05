import { randomUUID } from 'node:crypto';
import { GetCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { describePluginStoreContract } from '@racket-club/plugin-sdk/testing';
import { describe, expect, it } from 'vitest';
import {
  award,
  balanceOf,
  entriesOf,
  type LedgerEntry,
  purchase,
} from '../../../../plugins/gamification/src/index';
import { localNames } from '../local-aws';
import { createDb } from './client';
import { dynamoPluginStore } from './plugin-store';

const db = createDb(localNames.table);

// A fresh tenant per test, so each starts with an empty store.
describePluginStoreContract('DynamoDB', () =>
  dynamoPluginStore(db, `test-${randomUUID()}`, 'contract'),
);

describe('dynamoPluginStore', () => {
  const tenantId = `test-${randomUUID()}`;
  const stringing = dynamoPluginStore(db, tenantId, 'stringing');
  const gamification = dynamoPluginStore(db, tenantId, 'gamification');

  it('stores and returns JSON values, and deletes them', async () => {
    const order = { id: 'o1', tension: 25, strings: ['BG65'], paid: false };
    await stringing.put('order#o1', order);
    expect(await stringing.get('order#o1')).toEqual(order);
    await stringing.delete('order#o1');
    expect(await stringing.get('order#o1')).toBeUndefined();
  });

  it("can't read another plugin's records, whatever key it asks for", async () => {
    await stringing.put('secret', { coins: 999 });
    expect(await gamification.get('secret')).toBeUndefined();
    // Keys that try to climb into another namespace stay inside the caller's own.
    for (const key of ['../stringing#secret', '#P#stringing#secret', 'stringing#secret']) {
      expect(await gamification.get(key)).toBeUndefined();
    }
    // A plugin whose id is a prefix of another's can't reach it either.
    const s = dynamoPluginStore(db, tenantId, 'st');
    expect(await s.get('ringing#secret')).toBeUndefined();
    expect(await s.query('')).toEqual([]);
    expect(await gamification.query('')).not.toContainEqual(
      expect.objectContaining({ key: 'secret' }),
    );
    expect(await stringing.get('secret')).toEqual({ coins: 999 });
  });

  it("can't read or change the same plugin's records in another tenant", async () => {
    await stringing.put('order#o2', { id: 'o2' });
    await stringing.transact([{ kind: 'add', key: 'count', by: 1 }]);
    const otherTenant = dynamoPluginStore(db, `test-${randomUUID()}`, 'stringing');
    expect(await otherTenant.get('order#o2')).toBeUndefined();
    expect(await otherTenant.query('')).toEqual([]);
    await otherTenant.transact([{ kind: 'add', key: 'count', by: 5 }]);
    expect(await stringing.get('count')).toBe(1);
  });

  it('writes only under T#<tenant>#P#<pluginId>#, never over core keys', async () => {
    await gamification.put('ledger#u1', [{ xp: 10 }]);
    await gamification.transact([
      { kind: 'put', key: 'entry#u1', value: 1, ifNotExists: true },
      { kind: 'add', key: 'xp#u1', by: 10 },
    ]);
    const raw = await db.client.send(
      new GetCommand({
        TableName: db.table,
        Key: { pk: `T#${tenantId}#P#gamification#`, sk: 'ledger#u1' },
      }),
    );
    expect(raw.Item?.value).toEqual([{ xp: 10 }]);

    const ours = await db.client.send(
      new ScanCommand({
        TableName: db.table,
        FilterExpression: 'pluginId = :p AND begins_with(pk, :t)',
        ExpressionAttributeValues: { ':p': 'gamification', ':t': `T#${tenantId}#` },
      }),
    );
    for (const item of ours.Items ?? []) {
      expect(item.pk).toMatch(new RegExp(`^T#${tenantId}#P#gamification#`));
    }
  });

  it('rejects invalid plugin ids and empty keys', async () => {
    expect(() => dynamoPluginStore(db, tenantId, 'Bad#Id')).toThrow();
    await expect(stringing.get('')).rejects.toThrow();
  });
});

describe('gamification ledger on DynamoDB', () => {
  const entry = (id: string, xp: number, coins: number): LedgerEntry => ({
    id,
    userId: 'u1',
    xp,
    coins,
    reason: 'attend',
    at: '2026-12-01T00:00:00.000Z',
  });

  it('lands all of 20 parallel awards for one student, and a repeated source id once', async () => {
    const store = dynamoPluginStore(db, `test-${randomUUID()}`, 'gamification');
    const added = await Promise.all(
      Array.from({ length: 20 }, (_, i) => award(store, entry(`e${i}#attend`, 10, 5))),
    );
    expect(added.every(Boolean)).toBe(true);
    expect(await award(store, entry('e0#attend', 10, 5))).toBe(false);
    expect(await balanceOf(store, 'u1')).toEqual({ xp: 200, coins: 100, level: 2 });
    expect(await entriesOf(store, 'u1')).toHaveLength(20);
  });

  it('refuses a purchase that would take coins below zero', async () => {
    const store = dynamoPluginStore(db, `test-${randomUUID()}`, 'gamification');
    await award(store, entry('e1#attend', 60, 29));
    const cap = {
      id: 'cap-red',
      name: { en: 'Red cap', vi: 'Mũ đỏ' },
      slot: 'headwear',
      priceCoins: 30,
      minLevel: 1,
    } as const;
    const now = new Date('2026-12-01T00:00:00.000Z');
    expect(await purchase(store, cap, 'u1', now)).toEqual({
      kind: 'rejected',
      reason: 'not-enough-coins',
    });
    expect((await balanceOf(store, 'u1')).coins).toBe(29);
  });
});
