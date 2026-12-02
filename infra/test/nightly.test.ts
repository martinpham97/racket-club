import { App, Validations } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { AwsSolutionsChecks } from 'cdk-nag';
import { describe, expect, it } from 'vitest';
import { NightlyStack } from '../lib/nightly-stack';
import { type Fetch, smoke } from '../scripts/smoke';

const make = () => {
  const app = new App();
  const stack = new NightlyStack(app, 'Nightly', { subjectPrefix: 'repo:owner@1/name@2' });
  return { app, template: Template.fromStack(stack) };
};

describe('nightly stack', () => {
  const { template } = make();
  const policies = JSON.stringify(template.findResources('AWS::IAM::Policy'));

  it('lets only runs of main assume the deployer, through GitHub OIDC', () => {
    template.hasResourceProperties('AWS::IAM::Role', {
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Action: 'sts:AssumeRoleWithWebIdentity',
            Condition: {
              StringEquals: {
                'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com',
                'token.actions.githubusercontent.com:sub':
                  'repo:owner@1/name@2:ref:refs/heads/main',
              },
            },
          }),
        ],
      },
    });
  });

  it('confines the deployer to the RacketClub-nightly stack and its leftovers', () => {
    expect(policies).toContain(':stack/RacketClub-nightly/*');
    expect(policies).toContain(':table/RacketClub-nightly-*');
    expect(policies).toContain('arn:aws:s3:::racketclub-nightly-*');
    expect(policies).toContain(
      '"aws:ResourceTag/aws:cloudformation:stack-name":"RacketClub-nightly"',
    );
    // Admin rights only through CloudFormation, never directly.
    expect(policies).not.toMatch(/"Action":"\*"|AdministratorAccess/);
  });

  it('passes cdk-nag (AwsSolutions)', () => {
    const app = new App();
    new NightlyStack(app, 'Nightly', { subjectPrefix: 'repo:owner@1/name@2' });
    Validations.of(app).addPlugins(new AwsSolutionsChecks(app));
    expect(() => app.synth()).not.toThrow();
  });
});

describe('smoke test', () => {
  const app = 'https://d1.cloudfront.net';
  const domain = 'https://rc.auth.ap-southeast-2.amazoncognito.com';
  const healthy: Record<string, [number, string, string?]> = {
    [`${app}/`]: [200, 'text/html'],
    [`${app}/admin`]: [200, 'text/html'],
    [`${app}/api/me`]: [401, 'application/json'],
    [`${app}/api/config`]: [
      200,
      'application/json',
      JSON.stringify({ auth: { mode: 'cognito', userPoolClientId: 'c1', domain } }),
    ],
  };
  const fetchFrom =
    (routes: Record<string, [number, string, string?]>, login = 200): Fetch =>
    async (url) => {
      const [status, type, body = ''] = url.startsWith(`${domain}/login?`)
        ? [login, 'text/html']
        : (routes[url] ?? [404, 'text/plain']);
      return { status, headers: { get: () => type }, text: async () => body };
    };

  it('passes a healthy deployment, and asks for the app client sign-in page', async () => {
    const seen: string[] = [];
    const f = fetchFrom(healthy);
    expect(
      await smoke(`${app}/`, (u) => {
        seen.push(u);
        return f(u);
      }),
    ).toEqual([]);
    const login = new URL(seen.find((u) => u.startsWith(domain)) as string);
    expect(login.searchParams.get('client_id')).toBe('c1');
    expect(login.searchParams.get('redirect_uri')).toBe(`${app}/auth/callback`);
  });

  it('reports each broken part', async () => {
    const broken = {
      ...healthy,
      [`${app}/admin`]: [403, 'text/html'] as [number, string],
      [`${app}/api/me`]: [200, 'application/json'] as [number, string],
      [`${app}/api/config`]: [
        200,
        'application/json',
        JSON.stringify({ auth: { mode: 'mock' } }),
      ] as [number, string, string],
    };
    expect(await smoke(app, fetchFrom(broken))).toEqual([
      '/admin: 403, expected 200',
      '/api/me: 200, expected 401',
      '/api/config: sign-in is not Cognito ({"mode":"mock"})',
    ]);
    expect(await smoke(app, fetchFrom(healthy, 400))).toEqual(['sign-in page: 400, expected 200']);
    // The SPA fallback answers unknown paths with the app's HTML: that is not the API.
    const html: typeof healthy = {
      ...healthy,
      [`${app}/api/config`]: [200, 'text/html', '<!doctype html>'],
    };
    expect(await smoke(app, fetchFrom(html))).toEqual(['/api/config: content-type text/html']);
  });
});
