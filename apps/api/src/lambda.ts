import { handle } from 'hono/aws-lambda';
import { buildLambdaApp } from './server';

// Built once per Lambda container, reused across requests.
export const handler = handle(buildLambdaApp());
