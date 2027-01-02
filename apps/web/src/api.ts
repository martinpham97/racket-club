import { currentIdToken } from './auth/cognito';
import type { AppConfig } from './config';

/** A failed API call; `body` carries details such as the fields to fix. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: { error?: string; fields?: string[]; message?: string },
  ) {
    super(body.error ?? `Request failed (${status})`);
  }
}

let config: AppConfig | null = null;
export function configureApi(c: AppConfig) {
  config = c;
}

/**
 * Fetch wrapper for /api. Local dev (mock auth) sends the chosen mock user; in AWS it sends the
 * Cognito ID token, which API Gateway verifies before the request reaches the API.
 */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await (await apiFetch(path, init)).json()) as T;
}

/** Save a file the API sends (a CSV export) under the name it gives, signed in as for `api`. */
export async function download(path: string) {
  const res = await apiFetch(path);
  const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1];
  const url = URL.createObjectURL(await res.blob());
  const link = document.createElement('a');
  link.href = url;
  link.download = name ?? 'export.csv';
  link.click();
  URL.revokeObjectURL(url);
}

/** The request with the user's credentials; throws ApiError for a failed one. */
async function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('content-type', 'application/json');
  if (config?.auth.mode === 'cognito') {
    const token = await currentIdToken(config);
    if (token) headers.set('authorization', `Bearer ${token}`);
  } else {
    const mock = sessionStorage.getItem('rc.mockUser');
    if (mock) headers.set('x-mock-user', mock);
  }
  const res = await fetch(`/api${path}`, { ...init, headers });
  if (!res.ok) throw new ApiError(res.status, await res.json().catch(() => ({})));
  return res;
}
