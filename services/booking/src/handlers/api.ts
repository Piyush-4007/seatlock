import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { z } from 'zod';
import { makeDocClient } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { stableHash, withIdempotency } from '@seatlock/shared/idempotency';
import {
  createGaHold,
  createSeatHold,
  deriveHoldId,
  getHold,
  releaseHold,
  type BookingDeps,
  type Hold,
} from '../holds.js';

const env = (k: string, fallback?: string) => {
  const v = process.env[k] ?? fallback;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

const deps: BookingDeps = {
  ddb: makeDocClient({ region: process.env.AWS_REGION }),
  table: env('TABLE_NAME', 'seatlock'),
  region: env('AWS_REGION', 'ap-south-1'),
  now: () => Date.now(),
  holdTtlMs: Number(env('HOLD_TTL_SECONDS', '300')) * 1000,
};

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/);
const HoldBody = z
  .object({
    eventId: Id,
    seats: z
      .array(z.object({ block: Id, seat: Id }).strict())
      .min(1)
      .max(10)
      .optional(),
    quantity: z.number().int().min(1).max(10).optional(),
  })
  .strict()
  .refine((b) => (b.seats === undefined) !== (b.quantity === undefined), {
    message: 'Send exactly one of "seats" or "quantity"',
  });

const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}) => ({
  statusCode,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const publicHold = (h: Hold) => ({
  holdId: h.holdId,
  eventId: h.eventId,
  kind: h.kind,
  seats: h.seats.map(({ block, seat }) => ({ block, seat })),
  quantity: h.ga?.quantity,
  status: h.status,
  region: h.region,
  expiresAt: new Date(h.expiresAt).toISOString(),
  releasedReason: h.releasedReason,
  releasedAt: h.releasedAt ? new Date(h.releasedAt).toISOString() : undefined,
});

function header(e: APIGatewayProxyEventV2, name: string): string | undefined {
  return e.headers?.[name] ?? e.headers?.[name.toLowerCase()];
}

function buyerOf(e: APIGatewayProxyEventV2): string {
  // Sprint 3 replaces this with the buyer id inside the signed admission token.
  const b = header(e, 'x-buyer-id');
  if (!b || !/^[A-Za-z0-9_-]{1,64}$/.test(b)) {
    throw new AppError(
      401,
      'BUYER_REQUIRED',
      'x-buyer-id header (1-64 chars [A-Za-z0-9_-]) is required',
    );
  }
  return b;
}

async function route(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const key = e.routeKey;

  if (key === 'GET /health') {
    return json(200, { ok: true, region: deps.region, version: process.env.SEATLOCK_VERSION });
  }

  if (key === 'POST /holds') {
    const buyerId = buyerOf(e);
    const idem = header(e, 'idempotency-key');
    if (!idem || !/^[A-Za-z0-9_-]{8,64}$/.test(idem)) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header (8-64 chars) is required',
      );
    }
    let raw: unknown;
    try {
      raw = JSON.parse(
        e.body ? (e.isBase64Encoded ? Buffer.from(e.body, 'base64').toString() : e.body) : '',
      );
    } catch {
      throw new AppError(400, 'BAD_JSON', 'Body must be JSON');
    }
    const body = HoldBody.parse(raw);
    const holdId = deriveHoldId(buyerId, idem);
    const res = await withIdempotency(
      { ddb: deps.ddb, table: deps.table, now: deps.now },
      `${buyerId}:${idem}`,
      stableHash(body),
      async () => {
        const hold = body.seats
          ? await createSeatHold(deps, {
              holdId,
              eventId: body.eventId,
              buyerId,
              seats: body.seats,
            })
          : await createGaHold(deps, {
              holdId,
              eventId: body.eventId,
              buyerId,
              quantity: body.quantity!,
            });
        return { status: 201, body: publicHold(hold) };
      },
    );
    return json(res.status, res.body, res.replayed ? { 'idempotent-replay': 'true' } : {});
  }

  const holdId = e.pathParameters?.holdId;
  if ((key === 'GET /holds/{holdId}' || key === 'DELETE /holds/{holdId}') && holdId) {
    if (!/^[A-Za-z0-9]{1,40}$/.test(holdId))
      throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
    const buyerId = buyerOf(e);
    if (key === 'GET /holds/{holdId}') {
      const h = await getHold(deps, holdId);
      if (!h || h.buyerId !== buyerId) throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
      return json(200, publicHold(h));
    }
    const h = await releaseHold(deps, holdId, 'CANCELLED', { buyerId });
    return json(200, publicHold(h));
  }

  throw new AppError(404, 'NOT_FOUND', `No route ${key}`);
}

export async function handler(
  e: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await route(e);
  } catch (err) {
    if (err instanceof AppError) {
      return json(
        err.status,
        { error: { code: err.code, message: err.message, details: err.details } },
        err.retryable ? { 'retry-after': '1' } : {},
      );
    }
    if (err instanceof z.ZodError) {
      return json(400, {
        error: { code: 'VALIDATION', message: 'Invalid request', details: err.issues },
      });
    }
    console.error(
      JSON.stringify({
        msg: 'unhandled',
        route: e.routeKey,
        err: String(err),
        stack: (err as Error)?.stack,
      }),
    );
    return json(500, { error: { code: 'INTERNAL', message: 'Internal error' } });
  }
}
