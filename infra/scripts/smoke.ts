/**
 * HTTPS smoke test of a deployed Racket Club: the app and admin console load, the API answers
 * with real (Cognito) sign-in, rejects unsigned requests, and the sign-in page opens for the
 * app. Real sign-in needs a person (MFA), so that stays a manual check.
 */
export type Fetch = (url: string) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

export async function smoke(appUrl: string, fetch: Fetch): Promise<string[]> {
  const base = appUrl.replace(/\/+$/, '');
  const problems: string[] = [];
  const get = async (path: string, expect: number, type?: string) => {
    try {
      const res = await fetch(`${base}${path}`);
      const ct = res.headers.get('content-type') ?? '';
      if (res.status !== expect) problems.push(`${path}: ${res.status}, expected ${expect}`);
      else if (type && !ct.includes(type)) problems.push(`${path}: content-type ${ct}`);
      else return await res.text();
      return null;
    } catch (e) {
      problems.push(`${path}: ${(e as Error).message}`);
      return null;
    }
  };

  await get('/', 200, 'text/html');
  await get('/admin', 200, 'text/html');
  await get('/api/me', 401);
  const body = await get('/api/config', 200, 'application/json');
  if (body !== null) {
    const auth = (
      JSON.parse(body) as { auth?: { mode?: string; userPoolClientId?: string; domain?: string } }
    ).auth;
    if (auth?.mode !== 'cognito' || !auth.userPoolClientId || !auth.domain) {
      problems.push(`/api/config: sign-in is not Cognito (${JSON.stringify(auth)})`);
    } else {
      const login = new URL('/login', auth.domain);
      login.search = new URLSearchParams({
        client_id: auth.userPoolClientId,
        response_type: 'code',
        scope: 'openid email profile',
        redirect_uri: `${base}/auth/callback`,
        code_challenge: 'smoke-test-challenge-0000000000000000000000000',
        code_challenge_method: 'S256',
      }).toString();
      try {
        const res = await fetch(login.toString());
        if (res.status !== 200) problems.push(`sign-in page: ${res.status}, expected 200`);
      } catch (e) {
        problems.push(`sign-in page: ${(e as Error).message}`);
      }
    }
  }
  return problems;
}
