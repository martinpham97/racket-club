import { describe, expect, it } from 'vitest';
import {
  emptyBucket,
  emptyTable,
  findResources,
  removeUsers,
  resetSandbox,
} from '../scripts/sandbox-reset';

type Handler = (input: Record<string, unknown>) => unknown;
/** A client whose `send` dispatches on the command's class name, recording every call. */
const fake = (handlers: Record<string, Handler>) => {
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  return {
    calls,
    async send(cmd: { constructor: { name: string }; input: Record<string, unknown> }) {
      const name = cmd.constructor.name;
      calls.push({ name, input: cmd.input });
      const h = handlers[name];
      if (!h) throw new Error(`unexpected ${name}`);
      return h(cmd.input);
    },
  };
};

const resources = [
  {
    ResourceType: 'AWS::DynamoDB::GlobalTable',
    LogicalResourceId: 'TableCD117FA1',
    PhysicalResourceId: 't',
  },
  { ResourceType: 'AWS::S3::Bucket', LogicalResourceId: 'WebXYZ', PhysicalResourceId: 'web' },
  {
    ResourceType: 'AWS::S3::Bucket',
    LogicalResourceId: 'Uploads4F6EB0FD',
    PhysicalResourceId: 'up',
  },
  {
    ResourceType: 'AWS::Cognito::UserPool',
    LogicalResourceId: 'Users0A0EEA89',
    PhysicalResourceId: 'pool',
  },
  {
    ResourceType: 'AWS::Cognito::UserPoolUser',
    LogicalResourceId: 'OwnerUser',
    PhysicalResourceId: 'coach@x.com',
  },
];

/** A table of `n` items whose scan pages hold 30 and whose first batch write is throttled once. */
const table = (n: number, onPass: (add: (pk: string) => void) => void = () => {}) => {
  let items = Array.from({ length: n }, (_, i) => ({ pk: { S: `p${i}` }, sk: { S: 'DATA' } }));
  let throttled = false;
  return fake({
    DescribeTableCommand: () => {
      onPass((pk) => items.push({ pk: { S: pk }, sk: { S: 'DATA' } }));
      return {
        Table: { KeySchema: [{ AttributeName: 'pk' }, { AttributeName: 'sk' }] },
      };
    },
    // Pages continue after the last key returned, as in DynamoDB, so deletes don't shift them.
    ScanCommand: (input) => {
      const after = (input.ExclusiveStartKey as { pk: { S: string } } | undefined)?.pk.S;
      const order = (pk: string) => (pk === 'late' ? n : Number(pk.slice(1)));
      const rest = items.filter((it) => after === undefined || order(it.pk.S) > order(after));
      const page = rest.slice(0, 30);
      return { Items: page, LastEvaluatedKey: rest.length > 30 ? page.at(-1) : undefined };
    },
    BatchWriteItemCommand: (input) => {
      const reqs = (
        input.RequestItems as { t: Array<{ DeleteRequest: { Key: { pk: { S: string } } } }> }
      ).t;
      const done = throttled ? reqs : reqs.slice(0, -2);
      const left = throttled ? [] : reqs.slice(-2);
      throttled = true;
      const gone = new Set(done.map((r) => r.DeleteRequest.Key.pk.S));
      items = items.filter((it) => !gone.has(it.pk.S));
      return { UnprocessedItems: left.length ? { t: left } : {} };
    },
  });
};

describe('sandbox reset', () => {
  it('finds the data resources of the stack, not the web bucket', async () => {
    const cfn = fake({ DescribeStackResourcesCommand: () => ({ StackResources: resources }) });
    expect(await findResources(cfn, 'RacketClub-x')).toEqual({
      table: 't',
      uploadsBucket: 'up',
      userPoolId: 'pool',
      ownerUsername: 'coach@x.com',
    });
  });

  it('deletes every item, in batches of 25, resending throttled ones', async () => {
    const dynamo = table(70);
    expect(await emptyTable(dynamo, 't')).toBe(70);
    const batches = dynamo.calls.filter((c) => c.name === 'BatchWriteItemCommand');
    for (const b of batches) {
      expect((b.input.RequestItems as { t: unknown[] }).t.length).toBeLessThanOrEqual(25);
    }
    expect(await emptyTable(dynamo, 't')).toBe(0);
  });

  it('deletes all object versions and delete markers, page by page', async () => {
    const s3 = fake({
      ListObjectVersionsCommand: (input) =>
        input.KeyMarker
          ? { Versions: [{ Key: 'b', VersionId: '2' }], IsTruncated: false }
          : {
              Versions: [{ Key: 'a', VersionId: '1' }],
              DeleteMarkers: [{ Key: 'a', VersionId: 'm' }],
              IsTruncated: true,
              NextKeyMarker: 'a',
              NextVersionIdMarker: 'm',
            },
      DeleteObjectsCommand: () => ({}),
    });
    expect(await emptyBucket(s3, 'up')).toBe(3);
  });

  it('removes every user but the coach, even a Google account with the same email', async () => {
    const cognito = fake({
      AdminGetUserCommand: (input) => {
        expect(input.Username).toBe('coach@x.com');
        return { Username: 'uuid-coach' };
      },
      ListUsersCommand: (input) =>
        input.PaginationToken
          ? { Users: [{ Username: 'Google_123' }] }
          : {
              Users: [{ Username: 'uuid-coach' }, { Username: 'uuid-student' }],
              PaginationToken: 'n',
            },
      AdminDeleteUserCommand: () => ({}),
    });
    expect(await removeUsers(cognito, 'pool', 'coach@x.com')).toEqual([
      'uuid-student',
      'Google_123',
    ]);
  });

  it('empties the table again when hooks write after the first pass', async () => {
    // A plugin hook reacting to booking.cancelled writes one record after the first pass.
    let pass = 0;
    const dynamo = table(3, (add) => {
      if (++pass === 2) add('late');
    });
    const clients = {
      cfn: fake({ DescribeStackResourcesCommand: () => ({ StackResources: resources }) }),
      dynamo,
      s3: fake({
        ListObjectVersionsCommand: () => ({ IsTruncated: false }),
        DeleteObjectsCommand: () => ({}),
      }),
      cognito: fake({
        AdminGetUserCommand: () => ({ Username: 'uuid-coach' }),
        ListUsersCommand: () => ({ Users: [] }),
        AdminDeleteUserCommand: () => ({}),
      }),
    };
    const lines: string[] = [];
    await resetSandbox(clients, 'RacketClub-x', { settleMs: 0, log: (l) => lines.push(l) });
    expect(lines.at(-1)).toBe('  table items removed: 4');
    expect(pass).toBe(3); // the third pass found nothing and stopped
  });
});
