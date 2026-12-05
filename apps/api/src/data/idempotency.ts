import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { Clock } from '@racket-club/core';
import { HOOK_LEASE_MS, type IdempotencyStore } from '@racket-club/plugin-sdk';
import type { Db } from './client';

/** Long enough to outlast every SQS/EventBridge retry of the same event. */
const KEEP_DAYS = 7;

/**
 * Claims on `T#<tenant>#IDEMP#<key>`. A claim is an `in-progress` item with a lease; a
 * conditional put takes it only when there is none or the lease has expired, so one worker
 * wins across retries and concurrent deliveries. `done` items are never taken again. Items
 * expire through the table's TTL (`expiresAt`).
 */
export function dynamoIdempotencyStore(db: Db, tenantId: string, clock: Clock): IdempotencyStore {
  const Key = (key: string) => ({ pk: `T#${tenantId}#IDEMP#${key}`, sk: 'IDEMP' });
  const expiresAt = (now: Date) => Math.floor(now.getTime() / 1000) + KEEP_DAYS * 24 * 3600;
  return {
    async claim(key) {
      const now = clock.now();
      try {
        await db.client.send(
          new PutCommand({
            TableName: db.table,
            Item: {
              ...Key(key),
              status: 'in-progress',
              leaseUntil: now.getTime() + HOOK_LEASE_MS,
              claimedAt: now.toISOString(),
              expiresAt: expiresAt(now),
            },
            ConditionExpression:
              'attribute_not_exists(pk) OR (#status = :inProgress AND leaseUntil < :now)',
            ExpressionAttributeNames: { '#status': 'status' },
            ExpressionAttributeValues: { ':inProgress': 'in-progress', ':now': now.getTime() },
          }),
        );
        return 'claimed';
      } catch (err) {
        if (!(err instanceof ConditionalCheckFailedException)) throw err;
      }
      const held = await db.client.send(
        new GetCommand({ TableName: db.table, Key: Key(key), ConsistentRead: true }),
      );
      // A claim written before leases existed has no status: skip it, as the old code did.
      return held.Item && held.Item.status !== 'in-progress' ? 'done' : 'in-progress';
    },
    async complete(key) {
      const now = clock.now();
      await db.client.send(
        new PutCommand({
          TableName: db.table,
          Item: {
            ...Key(key),
            status: 'done',
            doneAt: now.toISOString(),
            expiresAt: expiresAt(now),
          },
        }),
      );
    },
    async release(key) {
      await db.client.send(new DeleteCommand({ TableName: db.table, Key: Key(key) }));
    },
  };
}
