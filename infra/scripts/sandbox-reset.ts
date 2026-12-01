import {
  CloudFormationClient,
  DescribeStackResourcesCommand,
} from '@aws-sdk/client-cloudformation';
import {
  AdminDeleteUserCommand,
  AdminGetUserCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  type AttributeValue,
  BatchWriteItemCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ScanCommand,
  type WriteRequest,
} from '@aws-sdk/client-dynamodb';
import { DeleteObjectsCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';

/** The parts of a sandbox stack a reset empties, by their logical ids in racket-club-stack.ts. */
export interface SandboxResources {
  table: string;
  uploadsBucket: string;
  userPoolId: string;
  /** The coach's username (the CoachEmail parameter): kept, with their password and MFA. */
  ownerUsername: string;
}

// Only `send` is used, so tests can pass fakes.
interface Sender {
  // biome-ignore lint/suspicious/noExplicitAny: each client returns its own output types
  send(command: any): Promise<any>;
}
export interface ResetClients {
  cfn: Sender;
  dynamo: Sender;
  s3: Sender;
  cognito: Sender;
}

export const awsClients = (): ResetClients => ({
  cfn: new CloudFormationClient({}),
  dynamo: new DynamoDBClient({}),
  s3: new S3Client({}),
  cognito: new CognitoIdentityProviderClient({}),
});

export async function findResources(cfn: Sender, stack: string): Promise<SandboxResources> {
  const { StackResources = [] } = await cfn.send(
    new DescribeStackResourcesCommand({ StackName: stack }),
  );
  const byType = (type: string, prefix: string) => {
    const r = StackResources.find(
      (x: { ResourceType?: string; LogicalResourceId?: string }) =>
        x.ResourceType === type && x.LogicalResourceId?.startsWith(prefix),
    );
    if (!r?.PhysicalResourceId) throw new Error(`${stack} has no ${prefix} (${type})`);
    return r.PhysicalResourceId as string;
  };
  return {
    table: byType('AWS::DynamoDB::GlobalTable', 'Table'),
    uploadsBucket: byType('AWS::S3::Bucket', 'Uploads'),
    userPoolId: byType('AWS::Cognito::UserPool', 'Users'),
    ownerUsername: byType('AWS::Cognito::UserPoolUser', 'OwnerUser'),
  };
}

/** Deletes every item; returns how many. BatchWriteItem takes 25 at a time. */
export async function emptyTable(dynamo: Sender, table: string): Promise<number> {
  const { Table } = await dynamo.send(new DescribeTableCommand({ TableName: table }));
  const keys: string[] = (Table?.KeySchema ?? []).map(
    (k: { AttributeName: string }) => k.AttributeName,
  );
  let deleted = 0;
  let start: Record<string, AttributeValue> | undefined;
  do {
    const page = await dynamo.send(
      new ScanCommand({
        TableName: table,
        ProjectionExpression: keys.map((_, i) => `#k${i}`).join(', '),
        ExpressionAttributeNames: Object.fromEntries(keys.map((k, i) => [`#k${i}`, k])),
        ExclusiveStartKey: start,
      }),
    );
    const items: Record<string, AttributeValue>[] = page.Items ?? [];
    for (let i = 0; i < items.length; i += 25) {
      let requests: WriteRequest[] = items
        .slice(i, i + 25)
        .map((Key) => ({ DeleteRequest: { Key } }));
      // Throttled requests come back unprocessed: send them again.
      for (let attempt = 0; requests.length > 0; attempt++) {
        if (attempt > 0)
          await new Promise((r) => setTimeout(r, Math.min(2000, 100 * 2 ** attempt)));
        const out = await dynamo.send(
          new BatchWriteItemCommand({ RequestItems: { [table]: requests } }),
        );
        requests = out.UnprocessedItems?.[table] ?? [];
      }
      deleted += Math.min(25, items.length - i);
    }
    start = page.LastEvaluatedKey;
  } while (start);
  return deleted;
}

/** Deletes every object version and delete marker; returns how many. */
export async function emptyBucket(s3: Sender, bucket: string): Promise<number> {
  let deleted = 0;
  let KeyMarker: string | undefined;
  let VersionIdMarker: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, KeyMarker, VersionIdMarker }),
    );
    const objects = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].map(
      (v: { Key: string; VersionId?: string }) => ({ Key: v.Key, VersionId: v.VersionId }),
    );
    if (objects.length > 0) {
      await s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objects } }));
      deleted += objects.length;
    }
    KeyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    VersionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (KeyMarker);
  return deleted;
}

/** Deletes every user except the coach; returns the deleted usernames. */
export async function removeUsers(
  cognito: Sender,
  userPoolId: string,
  keep: string,
): Promise<string[]> {
  // The pool signs in by email alias, so Cognito stores the coach under a generated username;
  // resolve it exactly. Matching on email would also keep a Google account with the same email.
  const { Username: coach } = await cognito.send(
    new AdminGetUserCommand({ UserPoolId: userPoolId, Username: keep }),
  );
  const usernames: string[] = [];
  let PaginationToken: string | undefined;
  do {
    const page = await cognito.send(
      new ListUsersCommand({ UserPoolId: userPoolId, PaginationToken }),
    );
    for (const u of page.Users ?? []) if (u.Username !== coach) usernames.push(u.Username);
    PaginationToken = page.PaginationToken;
  } while (PaginationToken);
  for (const Username of usernames) {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username }));
  }
  return usernames;
}

/**
 * Back to a freshly deployed sandbox without redeploying: no data, no uploads, only the coach.
 * Deleting bookings emits `booking.cancelled`, and plugin hooks may write records a few seconds
 * later, so the table is emptied again until it stays empty.
 */
export async function resetSandbox(
  clients: ResetClients,
  stack: string,
  opts: { settleMs?: number; log?: (line: string) => void } = {},
) {
  const { settleMs = 15_000, log = console.log } = opts;
  const r = await findResources(clients.cfn, stack);
  log(`Resetting ${stack} (keeping the coach ${r.ownerUsername})`);
  log(
    `  users removed: ${(await removeUsers(clients.cognito, r.userPoolId, r.ownerUsername)).length}`,
  );
  log(`  uploads removed: ${await emptyBucket(clients.s3, r.uploadsBucket)}`);
  let total = await emptyTable(clients.dynamo, r.table);
  for (let pass = 0; pass < 4; pass++) {
    await new Promise((res) => setTimeout(res, settleMs));
    const late = await emptyTable(clients.dynamo, r.table);
    total += late;
    if (late === 0) break;
  }
  log(`  table items removed: ${total}`);
  return r;
}
