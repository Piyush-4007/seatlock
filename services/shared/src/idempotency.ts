import { createHash } from 'node:crypto';
import { DeleteCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, type Doc } from './ddb.js';
import { AppError } from './errors.js';
import { META, idemPk } from './keys.js';

export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface IdempotencyDeps {
  ddb: Doc;
  table: string;
  now: () => number;
  /** How long an in-progress record blocks a concurrent retry. */
  lockMs?: number;
  /** How long a completed response is replayable. */
  retentionMs?: number;
}

/** Stable JSON (sorted keys) so the same request always hashes the same. */
export function stableHash(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === 'object') {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
      );
    }
    return v;
  };
  return createHash('sha256')
    .update(JSON.stringify(norm(value)))
    .digest('base64url');
}

/**
 * Runs `fn` at most once per key and replays its response afterwards.
 *
 * - First call: claims the key (IN_PROGRESS + short lock), runs fn, stores the response.
 * - Retry after completion: returns the stored response (`replayed: true`).
 * - Retry while in progress: 409 REQUEST_IN_PROGRESS (retryable).
 * - Same key, different request body: 422 IDEMPOTENCY_KEY_REUSED.
 * - fn throws an unexpected (non-AppError) error: the claim is released so a retry can run.
 *
 * Callers should also make fn's own writes idempotent (e.g. ids derived from the key),
 * so even an expired lock can't cause a duplicate effect.
 */
export async function withIdempotency(
  deps: IdempotencyDeps,
  key: string,
  requestHash: string,
  fn: () => Promise<StoredResponse>,
): Promise<StoredResponse & { replayed: boolean }> {
  const now = deps.now();
  const lockMs = deps.lockMs ?? 30_000;
  const retentionMs = deps.retentionMs ?? 24 * 3600_000;
  const pk = idemPk(key);

  try {
    await deps.ddb.send(
      new PutCommand({
        TableName: deps.table,
        Item: {
          pk,
          sk: META,
          type: 'IDEM',
          status: 'IN_PROGRESS',
          request_hash: requestHash,
          locked_until: now + lockMs,
          ttl: Math.floor((now + retentionMs) / 1000),
        },
        ConditionExpression:
          'attribute_not_exists(pk) OR (#st = :inprog AND locked_until < :now AND request_hash = :h)',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':inprog': 'IN_PROGRESS', ':now': now, ':h': requestHash },
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const existing = await deps.ddb.send(
      new GetCommand({ TableName: deps.table, Key: { pk, sk: META }, ConsistentRead: true }),
    );
    const item = existing.Item;
    if (!item) {
      throw new AppError(409, 'REQUEST_IN_PROGRESS', 'Retry the request', undefined, true);
    }
    if (item.request_hash !== requestHash) {
      throw new AppError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was already used with a different request body',
      );
    }
    if (item.status === 'COMPLETED') {
      return { ...(item.response as StoredResponse), replayed: true };
    }
    throw new AppError(
      409,
      'REQUEST_IN_PROGRESS',
      'The same request is still being processed',
      undefined,
      true,
    );
  }

  let response: StoredResponse;
  try {
    response = await fn();
  } catch (err) {
    if (err instanceof AppError && !err.retryable) {
      // A definite business answer (e.g. seat taken) is itself the idempotent result.
      response = {
        status: err.status,
        body: { error: { code: err.code, message: err.message, details: err.details } },
      };
    } else {
      await deps.ddb
        .send(new DeleteCommand({ TableName: deps.table, Key: { pk, sk: META } }))
        .catch(() => undefined);
      throw err;
    }
  }

  await deps.ddb.send(
    new UpdateCommand({
      TableName: deps.table,
      Key: { pk, sk: META },
      UpdateExpression: 'SET #st = :done, #resp = :resp REMOVE locked_until',
      ExpressionAttributeNames: { '#st': 'status', '#resp': 'response' },
      ExpressionAttributeValues: { ':done': 'COMPLETED', ':resp': response },
    }),
  );
  return { ...response, replayed: false };
}
