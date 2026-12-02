/**
 * tsx scripts/nightly.ts deploy <templateUrl> | smoke | teardown
 *
 * The nightly Launch Stack test (.github/workflows/nightly.yml, task 0.7): deploy a published
 * release template as a coach would, smoke-test it over HTTPS, then delete it including what the
 * stack retains. Runs as the RacketClubNightly deployer role.
 */
import {
  CloudFormationClient,
  CreateStackCommand,
  DeleteStackCommand,
  DescribeStackEventsCommand,
  DescribeStackResourcesCommand,
  DescribeStacksCommand,
  type StackResource,
  waitUntilStackCreateComplete,
  waitUntilStackDeleteComplete,
} from '@aws-sdk/client-cloudformation';
import { CloudWatchLogsClient, DeleteLogGroupCommand } from '@aws-sdk/client-cloudwatch-logs';
import {
  CognitoIdentityProviderClient,
  DeleteUserPoolCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import { DeleteTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { GetCallerIdentityCommand, STSClient } from '@aws-sdk/client-sts';
import { NIGHTLY_STACK } from '../lib/nightly-stack';
import { emptyBucket } from './sandbox-reset';
import { smoke } from './smoke';

const StackName = NIGHTLY_STACK;
const cfn = new CloudFormationClient({});
const ignoreMissing = (e: { name?: string }) => {
  if (!/NotFound|NoSuch|ValidationError/.test(e.name ?? '')) throw e;
};

async function stackStatus(): Promise<string | null> {
  try {
    const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName }));
    return Stacks?.[0]?.StackStatus ?? null;
  } catch (e) {
    ignoreMissing(e as Error);
    return null;
  }
}

async function failures() {
  const { StackEvents = [] } = await cfn.send(new DescribeStackEventsCommand({ StackName }));
  return StackEvents.filter((e) => e.ResourceStatus?.endsWith('_FAILED'))
    .reverse()
    .map((e) => `${e.LogicalResourceId} ${e.ResourceStatus}: ${e.ResourceStatusReason}`);
}

async function deploy(templateUrl: string) {
  if (await stackStatus()) await teardown();
  const { Account } = await new STSClient({}).send(new GetCallerIdentityCommand({}));
  const region = await cfn.config.region();
  await cfn.send(
    new CreateStackCommand({
      StackName,
      TemplateURL: templateUrl,
      Capabilities: ['CAPABILITY_IAM'],
      RoleARN: `arn:aws:iam::${Account}:role/racket-club-nightly-cfn-exec-${region}`,
      Parameters: [
        { ParameterKey: 'AppName', ParameterValue: 'Nightly Club' },
        {
          ParameterKey: 'CoachEmail',
          // The SES mailbox simulator accepts mail without anyone receiving it.
          ParameterValue: process.env.NIGHTLY_COACH_EMAIL || 'success@simulator.amazonses.com',
        },
      ],
    }),
  );
  console.log(`Creating ${StackName} from ${templateUrl}`);
  try {
    await waitUntilStackCreateComplete({ client: cfn, maxWaitTime: 3600 }, { StackName });
  } catch {
    console.error(`${StackName} did not create:\n  ${(await failures()).join('\n  ')}`);
    process.exit(1);
  }
  console.log(`${StackName}: CREATE_COMPLETE`);
}

async function appUrl() {
  const { Stacks } = await cfn.send(new DescribeStacksCommand({ StackName }));
  const url = Stacks?.[0]?.Outputs?.find((o) => o.OutputKey === 'AppUrl')?.OutputValue;
  if (!url) throw new Error(`${StackName} has no AppUrl output`);
  return url;
}

/** Deletes the stack, then the table, uploads bucket, user pool and logs it leaves behind. */
async function teardown() {
  if (!(await stackStatus())) {
    console.log(`${StackName} does not exist`);
    return;
  }
  // Read the physical ids first: they are gone from view once the stack is deleted.
  const { StackResources = [] } = await cfn.send(new DescribeStackResourcesCommand({ StackName }));
  const ids = (type: string) =>
    StackResources.filter(
      (r: StackResource) => r.ResourceType === type && r.PhysicalResourceId,
    ).map((r) => r.PhysicalResourceId as string);
  await cfn.send(new DeleteStackCommand({ StackName }));
  await waitUntilStackDeleteComplete({ client: cfn, maxWaitTime: 3600 }, { StackName });
  console.log(`${StackName}: deleted`);

  const s3 = new S3Client({});
  for (const Bucket of ids('AWS::S3::Bucket')) {
    try {
      await emptyBucket(s3, Bucket);
      await s3.send(new DeleteBucketCommand({ Bucket }));
      console.log(`  bucket ${Bucket}: deleted`);
    } catch (e) {
      ignoreMissing(e as Error);
    }
  }
  const dynamo = new DynamoDBClient({});
  for (const TableName of ids('AWS::DynamoDB::GlobalTable')) {
    await dynamo.send(new DeleteTableCommand({ TableName })).catch(ignoreMissing);
    console.log(`  table ${TableName}: deleted`);
  }
  const cognito = new CognitoIdentityProviderClient({});
  for (const UserPoolId of ids('AWS::Cognito::UserPool')) {
    await cognito.send(new DeleteUserPoolCommand({ UserPoolId })).catch(ignoreMissing);
    console.log(`  user pool ${UserPoolId}: deleted`);
  }
  const logs = new CloudWatchLogsClient({});
  for (const fn of ids('AWS::Lambda::Function')) {
    await logs
      .send(new DeleteLogGroupCommand({ logGroupName: `/aws/lambda/${fn}` }))
      .catch(ignoreMissing);
  }
}

const [action, arg] = process.argv.slice(2);
if (action === 'deploy' && arg) await deploy(arg);
else if (action === 'smoke') {
  const url = await appUrl();
  const problems = await smoke(url, (u) => globalThis.fetch(u));
  if (problems.length) {
    console.error(`Smoke test of ${url} failed:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  console.log(`Smoke test of ${url}: ok`);
} else if (action === 'teardown') await teardown();
else {
  console.error('usage: tsx scripts/nightly.ts deploy <templateUrl> | smoke | teardown');
  process.exit(2);
}
