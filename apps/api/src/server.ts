import { CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { SSMClient } from '@aws-sdk/client-ssm';
import config from '../../../racket-club.config';
import { createApp } from './app';
import { cognitoAuth, mockAuth } from './auth';
import { dynamoBookingStore } from './data/booking-store';
import { createDb } from './data/client';
import { dynamoInboxStore } from './data/inbox';
import { dynamoScheduleStore } from './data/schedule-store';
import { dynamoSettingsStore } from './data/settings-store';
import { dynamoUserStore } from './data/user-store';
import { type GoogleSetup, googleSetup } from './google-sign-in';
import { memoryInboxStore } from './inbox-store';
import { defaultActivePlugins } from './plugins';
import { memoryScheduleStore } from './schedule-store';
import { memorySettingsStore } from './settings-store';
import { memoryUserStore } from './users';

/** Wires the app for a given environment. Shared by the local server and the Lambda handler. */
export function buildApp(env: Record<string, string | undefined> = process.env) {
  const local = env.AUTH_MODE === 'mock';
  const defaults = { activePlugins: defaultActivePlugins(env) };
  // Without a table (unit tests, e2e) settings and users live in memory.
  const data = env.TABLE_NAME ? createDb(env.TABLE_NAME).data : null;
  return createApp({
    plugins: config.plugins,
    settings: data ? dynamoSettingsStore(data, defaults) : memorySettingsStore(defaults),
    users: data ? dynamoUserStore(data) : memoryUserStore(),
    ...(data
      ? { schedule: dynamoScheduleStore(data), bookings: dynamoBookingStore(data) }
      : sharedMemory(memoryScheduleStore())),
    inbox: data ? dynamoInboxStore(data) : memoryInboxStore(),
    googleSetup: googleSetupFromEnv(env),
    auth: local ? mockAuth : cognitoAuth,
    env,
  });
}

/**
 * The app as the API Lambda runs it. Refuses to start unless tokens are checked by Cognito:
 * mock sign-in trusts a header anyone can send.
 */
export function buildLambdaApp(env: Record<string, string | undefined> = process.env) {
  if (env.AUTH_MODE !== 'cognito') {
    throw new Error(`The API Lambda needs AUTH_MODE=cognito, not "${env.AUTH_MODE ?? ''}"`);
  }
  return buildApp(env);
}

/** The stack sets these; without them (local dev) the setup step reports it is unavailable. */
export function googleSetupFromEnv(
  env: Record<string, string | undefined>,
): GoogleSetup | undefined {
  const { USER_POOL_ID, USER_POOL_CLIENT_ID, SSM_PREFIX } = env;
  if (!USER_POOL_ID || !USER_POOL_CLIENT_ID || !SSM_PREFIX) return undefined;
  return googleSetup({
    cognito: new CognitoIdentityProviderClient({}),
    ssm: new SSMClient({}),
    parameterPrefix: SSM_PREFIX,
    userPoolId: USER_POOL_ID,
    appClientId: USER_POOL_CLIENT_ID,
  });
}

/** Without a table, one in-memory store holds sessions and their bookings for both roles. */
const sharedMemory = <S>(store: S) => ({ schedule: store, bookings: store });
