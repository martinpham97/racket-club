import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  checkWrites,
  type PluginStore,
  type StoreWrite,
  type TransactResult,
} from '@racket-club/plugin-sdk';
import type { Db } from './client';

const PLUGIN_ID = /^[a-z][a-z0-9-]{1,39}$/;
/** Contenders on one counter (20 awards at once) can conflict several times in a row. */
const MAX_ATTEMPTS = 8;

/**
 * Where a plugin's record lives: one partition per plugin and tenant, with the plugin's key as
 * the sort key, so `query` is a `begins_with` on it. The pk is matched exactly, and the plugin
 * id can't contain '#', so no key one plugin chooses can reach another plugin's records,
 * another tenant's, or core data. One partition is plenty for one coach's plugin data.
 */
export function pluginRecordKey(tenantId: string, pluginId: string, key: string) {
  if (!PLUGIN_ID.test(pluginId)) throw new Error(`Invalid plugin id "${pluginId}"`);
  if (!key) throw new Error('Plugin store keys must not be empty');
  return { pk: pluginPartition(tenantId, pluginId), sk: key };
}

const pluginPartition = (tenantId: string, pluginId: string) => `T#${tenantId}#P#${pluginId}#`;

/** `ctx.store` for one plugin in one tenant. */
export function dynamoPluginStore(db: Db, tenantId: string, pluginId: string): PluginStore {
  if (!PLUGIN_ID.test(pluginId)) throw new Error(`Invalid plugin id "${pluginId}"`);
  const Key = (key: string) => pluginRecordKey(tenantId, pluginId, key);
  const TableName = db.table;

  const toTransactItem = (w: StoreWrite) => {
    if (w.kind === 'put') {
      return {
        Put: {
          TableName,
          Item: { ...Key(w.key), pluginId, value: w.value },
          ...(w.ifNotExists && { ConditionExpression: 'attribute_not_exists(pk)' }),
        },
      };
    }
    // A missing counter counts as 0, so it passes `min` only if `by` alone does.
    const need = w.min === undefined ? undefined : w.min - w.by;
    const condition =
      need === undefined
        ? undefined
        : need <= 0
          ? 'attribute_not_exists(#v) OR #v >= :need'
          : '#v >= :need';
    return {
      Update: {
        TableName,
        Key: Key(w.key),
        UpdateExpression: 'SET pluginId = :pluginId ADD #v :by',
        ExpressionAttributeNames: { '#v': 'value' },
        ExpressionAttributeValues: {
          ':pluginId': pluginId,
          ':by': w.by,
          ...(need !== undefined && { ':need': need }),
        },
        ...(condition && { ConditionExpression: condition }),
      },
    };
  };

  return {
    async get<T>(key: string) {
      const res = await db.client.send(
        new GetCommand({ TableName, Key: Key(key), ConsistentRead: true }),
      );
      return res.Item?.value as T | undefined;
    },
    async put(key, value, opts) {
      try {
        await db.client.send(
          new PutCommand({
            TableName,
            Item: { ...Key(key), pluginId, value },
            ...(opts?.ifNotExists && { ConditionExpression: 'attribute_not_exists(pk)' }),
          }),
        );
        return 'written';
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) return 'exists';
        throw err;
      }
    },
    async delete(key: string) {
      await db.client.send(new DeleteCommand({ TableName, Key: Key(key) }));
    },
    async query<T>(prefix: string) {
      const out: Array<{ key: string; value: T }> = [];
      let ExclusiveStartKey: Record<string, unknown> | undefined;
      do {
        const res = await db.client.send(
          new QueryCommand({
            TableName,
            KeyConditionExpression: prefix ? 'pk = :pk AND begins_with(sk, :prefix)' : 'pk = :pk',
            ExpressionAttributeValues: {
              ':pk': pluginPartition(tenantId, pluginId),
              ...(prefix && { ':prefix': prefix }),
            },
            ConsistentRead: true,
            ExclusiveStartKey,
          }),
        );
        for (const item of res.Items ?? []) out.push({ key: item.sk, value: item.value as T });
        ExclusiveStartKey = res.LastEvaluatedKey;
      } while (ExclusiveStartKey);
      return out;
    },
    async transact(writes): Promise<TransactResult> {
      checkWrites(writes);
      const TransactItems = writes.map(toTransactItem);
      for (let attempt = 1; ; attempt++) {
        try {
          await db.client.send(new TransactWriteCommand({ TransactItems }));
          return { kind: 'committed' };
        } catch (err) {
          if (!(err instanceof TransactionCanceledException)) throw err;
          const codes = (err.CancellationReasons ?? []).map((r) => r.Code);
          const index = codes.indexOf('ConditionalCheckFailed');
          if (index >= 0) {
            const reason = writes[index]?.kind === 'put' ? 'exists' : 'below-min';
            return { kind: 'rejected', index, reason };
          }
          if (!codes.includes('TransactionConflict') || attempt >= MAX_ATTEMPTS) throw err;
        }
        // Jittered, growing backoff so the contenders don't collide again in lockstep.
        await new Promise((r) => setTimeout(r, Math.random() * 10 * 2 ** attempt));
      }
    },
  };
}
