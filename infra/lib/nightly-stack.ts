import { Aws, CfnOutput, Duration, Stack, type StackProps, Validations } from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export const NIGHTLY_STACK = 'RacketClub-nightly';

export interface NightlyStackProps extends StackProps {
  /** GitHub OIDC `sub` prefix of the repo (see ReleaseStackProps.subjectPrefix). */
  subjectPrefix: string;
}

/**
 * What the nightly workflow needs to deploy the latest release as a coach would, smoke-test it
 * and delete it again (task 0.7). The deployer can only drive the `RacketClub-nightly` stack;
 * CloudFormation creates its resources with a separate execution role, and the deployer cleans
 * up what the stack retains on delete (table, uploads bucket, user pool, Lambda logs).
 */
export class NightlyStack extends Stack {
  constructor(scope: Construct, id: string, props: NightlyStackProps) {
    super(scope, id, props);
    const { account, region } = { account: Aws.ACCOUNT_ID, region: Aws.REGION };

    // A coach's template creates IAM roles, Lambda, CloudFront, Cognito... anything the stack
    // holds. Like a coach clicking Launch Stack, CloudFormation needs admin rights for that.
    const exec = new iam.Role(this, 'CfnExec', {
      roleName: `racket-club-nightly-cfn-exec-${region}`,
      assumedBy: new iam.ServicePrincipal('cloudformation.amazonaws.com'),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('AdministratorAccess')],
    });

    const deployer = new iam.Role(this, 'Deployer', {
      roleName: `racket-club-nightly-deployer-${region}`,
      description:
        'Assumed by the nightly workflow on main to deploy and delete RacketClub-nightly',
      maxSessionDuration: Duration.hours(2),
      // The account's GitHub OIDC provider: one per account, created by RacketClubReleases.
      assumedBy: new iam.WebIdentityPrincipal(
        `arn:aws:iam::${account}:oidc-provider/token.actions.githubusercontent.com`,
        {
          StringEquals: {
            'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
            // Scheduled and manual runs of the default branch only.
            'token.actions.githubusercontent.com:sub': `${props.subjectPrefix}:ref:refs/heads/main`,
          },
        },
      ),
    });
    const stackArn = `arn:aws:cloudformation:${region}:${account}:stack/${NIGHTLY_STACK}/*`;
    const bucketPrefix = NIGHTLY_STACK.toLowerCase();
    deployer.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          'cloudformation:CreateStack',
          'cloudformation:DeleteStack',
          'cloudformation:DescribeStacks',
          'cloudformation:DescribeStackEvents',
          'cloudformation:DescribeStackResources',
        ],
        resources: [stackArn],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({ actions: ['iam:PassRole'], resources: [exec.roleArn] }),
    );
    // The stack's RETAIN resources, found by the names CloudFormation gives them.
    deployer.addToPolicy(
      new iam.PolicyStatement({
        actions: ['dynamodb:DeleteTable', 'dynamodb:DescribeTable'],
        resources: [`arn:aws:dynamodb:${region}:${account}:table/${NIGHTLY_STACK}-*`],
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        actions: [
          's3:ListBucket',
          's3:ListBucketVersions',
          's3:DeleteObject',
          's3:DeleteObjectVersion',
          's3:DeleteBucket',
        ],
        resources: [`arn:aws:s3:::${bucketPrefix}-*`, `arn:aws:s3:::${bucketPrefix}-*/*`],
      }),
    );
    // User pool ids are random: only pools CloudFormation tagged as this stack's.
    deployer.addToPolicy(
      new iam.PolicyStatement({
        actions: ['cognito-idp:DeleteUserPool'],
        resources: [`arn:aws:cognito-idp:${region}:${account}:userpool/*`],
        conditions: {
          StringEquals: { 'aws:ResourceTag/aws:cloudformation:stack-name': NIGHTLY_STACK },
        },
      }),
    );
    deployer.addToPolicy(
      new iam.PolicyStatement({
        actions: ['logs:DeleteLogGroup'],
        resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/lambda/${NIGHTLY_STACK}-*`],
      }),
    );

    Validations.of(exec).acknowledge({
      id: 'AwsSolutions::AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/AdministratorAccess]',
      reason:
        'CloudFormation execution role for the nightly Launch Stack test: the coach template creates IAM, Lambda, CloudFront, Cognito and more, as a coach does with admin rights. Only the deployer can pass it.',
    });
    Validations.of(deployer).acknowledge(
      ...[
        `Resource::arn:aws:cloudformation:<AWS::Region>:<AWS::AccountId>:stack/${NIGHTLY_STACK}/*`,
        `Resource::arn:aws:dynamodb:<AWS::Region>:<AWS::AccountId>:table/${NIGHTLY_STACK}-*`,
        `Resource::arn:aws:s3:::${bucketPrefix}-*`,
        `Resource::arn:aws:s3:::${bucketPrefix}-*/*`,
        'Resource::arn:aws:cognito-idp:<AWS::Region>:<AWS::AccountId>:userpool/*',
        `Resource::arn:aws:logs:<AWS::Region>:<AWS::AccountId>:log-group:/aws/lambda/${NIGHTLY_STACK}-*`,
      ].map((f) => ({
        id: `AwsSolutions::AwsSolutions-IAM5[${f}]`,
        reason:
          'Names CloudFormation generates for the RacketClub-nightly stack; user pools are limited by its stack-name tag.',
      })),
    );

    new CfnOutput(this, 'DeployerRoleArn', {
      value: deployer.roleArn,
      description: 'Set as the NIGHTLY_ROLE_ARN variable of the GitHub repository',
    });
    new CfnOutput(this, 'ExecRoleArn', { value: exec.roleArn });
  }
}
