import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createEntities } from './entities';

export interface Db {
  client: DynamoDBDocumentClient;
  table: string;
  data: ReturnType<typeof createEntities>;
}

/** Endpoint, region and credentials come from the environment (Lambda, or `pnpm aws:env`). */
export function createDb(table: string): Db {
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return { client, table, data: createEntities(client, table) };
}

/** A write refused by its condition (ElectroDB wraps the SDK error, so look at both). */
export const isConditionFailure = (err: unknown) =>
  /ConditionalCheckFailed|conditional request failed/i.test(
    `${(err as { cause?: { name?: string } })?.cause?.name ?? ''} ${String(err)}`,
  );
