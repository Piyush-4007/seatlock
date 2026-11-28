import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { makeDocClient } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { b3Confirm, b3Hold, type B3Deps } from '../b3.js';

/** Baseline B3 API (src/b3.ts): POST /b3/holds and POST /b3/confirm on the MRSC table. */
/** Which replica this API writes to (the "Singapore" API runs in Mumbai: see b3-stack.ts). */
const REPLICA = process.env.B3_REPLICA_REGION ?? process.env.AWS_REGION ?? 'ap-south-1';
const deps: B3Deps = {
  ddb: makeDocClient({ region: REPLICA }),
  table: process.env.B3_TABLE ?? 'seatlock-b3',
  region: REPLICA,
  now: () => Date.now(),
  holdTtlMs: 300_000,
};

const json = (statusCode: number, body: unknown, extra: Record<string, string> = {}) => ({
  statusCode,
  headers: { 'content-type': 'application/json', 'x-seatlock-region': deps.region, ...extra },
  body: JSON.stringify(body),
});

/**
 * Retryable: throttling, and MRSC's ReplicatedWriteConflictException (two regions wrote the
 * same item at the same moment; one loses and nothing was written).
 */
const RETRY = new Set([
  'ReplicatedWriteConflictException',
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'InternalServerError',
  'ServiceUnavailable',
]);

export async function handler(
  e: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    const body = JSON.parse(e.body ?? '{}') as Record<string, string>;
    if (e.routeKey === 'POST /b3/holds') return json(201, await b3Hold(deps, body as never));
    if (e.routeKey === 'POST /b3/confirm') return json(200, await b3Confirm(deps, body as never));
    if (e.routeKey === 'GET /health') return json(200, { ok: true, region: deps.region });
    return json(404, { error: { code: 'NOT_FOUND', message: 'no route' } });
  } catch (err) {
    if (err instanceof AppError)
      return json(err.status, { error: { code: err.code, message: err.message } });
    const name = (err as { name?: string } | null)?.name ?? '';
    if (RETRY.has(name))
      return json(503, { error: { code: 'BUSY', message: name } }, { 'retry-after': '1' });
    if (err instanceof SyntaxError)
      return json(400, { error: { code: 'BAD_REQUEST', message: 'bad JSON' } });
    console.error(JSON.stringify({ msg: 'unhandled', err: String(err) }));
    return json(500, { error: { code: 'INTERNAL', message: 'Internal error' } });
  }
}
