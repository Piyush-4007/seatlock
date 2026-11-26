import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { z } from 'zod';
import { AppError } from '@seatlock/shared/errors';
import { stableHash, withIdempotency } from '@seatlock/shared/idempotency';
import { gatewayKeys } from '@seatlock/shared/secrets';
import { SIGNATURE_HEADER, verifyWebhook } from '@seatlock/shared/webhook';
import {
  createGaHold,
  createSeatHold,
  deriveHoldId,
  getHold,
  releaseHold,
  type Hold,
} from '../holds.js';
import { createOrder, getOrder, type Order } from '../payments/orders.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';

const deps = paymentDepsFromEnv();
const sqs = new SQSClient({});
const WEBHOOK_QUEUE_URL = process.env.WEBHOOK_QUEUE_URL ?? '';
const GATEWAY_SECRET_ID = process.env.GATEWAY_SECRET_ID ?? 'seatlock/mockgw';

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
const OrderBody = z.object({ holdId: z.string().regex(/^[A-Za-z0-9]{1,40}$/) }).strict();

const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}) => ({
  statusCode,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined);

const publicHold = (h: Hold) => ({
  holdId: h.holdId,
  eventId: h.eventId,
  kind: h.kind,
  seats: h.seats.map(({ block, seat }) => ({ block, seat })),
  quantity: h.ga?.quantity,
  status: h.status,
  region: h.region,
  expiresAt: iso(h.expiresAt),
  releasedReason: h.releasedReason,
  releasedAt: iso(h.releasedAt),
  orderId: h.orderId,
});

const publicOrder = (o: Order) => ({
  orderId: o.orderId,
  holdId: o.holdId,
  eventId: o.eventId,
  state: o.state,
  amount: o.amount,
  currency: o.currency,
  intentId: o.intentId,
  // Only useful (and only shown) while the buyer still needs to pay.
  clientSecret: o.state === 'PENDING_PAYMENT' ? o.clientSecret : undefined,
  payBy: iso(o.holdExpiresAt),
  ticket: o.state === 'CONFIRMED' ? o.ticket : undefined,
  refundReason: o.refundReason,
  lastPaymentError: o.lastPaymentError,
});

function header(e: APIGatewayProxyEventV2, name: string): string | undefined {
  return e.headers?.[name] ?? e.headers?.[name.toLowerCase()];
}

function rawBody(e: APIGatewayProxyEventV2): string {
  return e.body ? (e.isBase64Encoded ? Buffer.from(e.body, 'base64').toString() : e.body) : '';
}

function parseJson(e: APIGatewayProxyEventV2): unknown {
  try {
    return JSON.parse(rawBody(e));
  } catch {
    throw new AppError(400, 'BAD_JSON', 'Body must be JSON');
  }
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
  deps.webhookUrl = `https://${e.requestContext.domainName}/webhooks/payment`;

  if (key === 'GET /health') {
    return json(200, { ok: true, region: deps.region, version: process.env.SEATLOCK_VERSION });
  }

  // Gateway -> us. Verify the signature, enqueue, answer fast; the worker applies it.
  if (key === 'POST /webhooks/payment') {
    const raw = rawBody(e);
    const { webhookSecret } = await gatewayKeys(GATEWAY_SECRET_ID);
    if (
      !verifyWebhook(webhookSecret, raw, header(e, SIGNATURE_HEADER), Math.floor(Date.now() / 1000))
    ) {
      throw new AppError(401, 'BAD_SIGNATURE', 'Webhook signature invalid or too old');
    }
    await sqs.send(new SendMessageCommand({ QueueUrl: WEBHOOK_QUEUE_URL, MessageBody: raw }));
    return json(200, { received: true });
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
    const body = HoldBody.parse(parseJson(e));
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

  // One order per hold; naturally idempotent (repeat calls return the same order + intent).
  if (key === 'POST /orders') {
    const buyerId = buyerOf(e);
    const { holdId } = OrderBody.parse(parseJson(e));
    return json(201, publicOrder(await createOrder(deps, holdId, buyerId)));
  }

  const orderId = e.pathParameters?.orderId;
  if (key === 'GET /orders/{orderId}' && orderId) {
    const buyerId = buyerOf(e);
    const o = /^[A-Za-z0-9]{1,48}$/.test(orderId) ? await getOrder(deps, orderId) : undefined;
    if (!o || o.buyerId !== buyerId) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order');
    return json(200, publicOrder(o));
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
