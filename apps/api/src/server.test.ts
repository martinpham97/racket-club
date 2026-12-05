import { describe, expect, it } from 'vitest';
import { buildLambdaApp } from './server';

describe('buildLambdaApp', () => {
  it('refuses to run the API Lambda without Cognito auth', () => {
    expect(() => buildLambdaApp({ AUTH_MODE: 'mock' })).toThrow(/AUTH_MODE=cognito/);
    expect(() => buildLambdaApp({})).toThrow(/AUTH_MODE=cognito/);
  });

  it('starts with Cognito auth', async () => {
    const app = buildLambdaApp({ AUTH_MODE: 'cognito' });
    expect((await app.request('/api/health')).status).toBe(200);
    // A mock-user header means nothing here.
    const res = await app.request('/api/me', {
      headers: {
        'x-mock-user': JSON.stringify({ id: 'x', email: 'x@example.com', roles: ['owner'] }),
      },
    });
    expect(res.status).toBe(401);
  });
});
