import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { z } from 'zod';
import { AppError } from '@seatlock/shared/errors';
import { stableHash, withIdempotency } from '@seatlock/shared/idempotency';
import { META, eventPk } from '@seatlock/shared/keys';
import { gatewayKeys, getSecret } from '@seatlock/shared/secrets';
import { verifyAdmission, type AdmissionToken } from '@seatlock/shared/tokens';
import { SIGNATURE_HEADER, verifyWebhook } from '@seatlock/shared/webhook';
import {
  createGaHold,
  createSeatHold,
  deriveHoldId,
  getHold,
  releaseHold,
  type Hold,
} from '../holds.js';
import { createOrder, getOrder, type Order, type PaymentDeps } from '../payments/orders.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';
import { makeDocClient } from '@seatlock/shared/ddb';
import { refreshChaos } from '../chaos.js';
import { fenceStatus, holdsSlot } from '../escrow/lease.js';
import { joinQueue, queueStatus, type QueueDeps } from '../queue.js';

const ADMISSION_SECRET_ID = process.env.ADMISSION_SECRET_ID ?? 'seatlock/admission';
const MULTI = process.env.MULTI_REGION === 'true';
const SELLING = ['ap-south-1', 'ap-south-2'];
const deps: PaymentDeps & QueueDeps = Object.assign(paymentDepsFromEnv(), {
  admissionKey: () => getSecret(ADMISSION_SECRET_ID),
  ...(MULTI
    ? { regionIndex: SELLING.indexOf(process.env.AWS_REGION ?? 'ap-south-1'), regionCount: 2 }
    : {}),
});
const PEER_API = process.env.PEER_API_URL ?? '';
const FWD = 'x-seatlock-forwarded';
const witness = MULTI
  ? makeDocClient({ region: process.env.WITNESS_REGION ?? 'ap-southeast-1' })
  : undefined;
let slotCache: { at: number; held: boolean } | undefined;
/** Has this region taken over the peer's slot? (cached 2 s; a witness read otherwise) */
async function peerTakenOverByMe(): Promise<boolean> {
  if (!MULTI || !deps.peer) return false;
  if (slotCache && Date.now() - slotCache.at < 2_000) return slotCache.held;
  const held = await holdsSlot(
    {
      witness: witness!,
      witnessTable: process.env.WITNESS_TABLE ?? 'seatlock-witness',
      region: deps.region,
    },
    deps.peer.region,
  ).catch(() => false);
  slotCache = { at: Date.now(), held };
  return held;
}
const sqs = new SQSClient({});
const WEBHOOK_QUEUE_URL = process.env.WEBHOOK_QUEUE_URL ?? '';
const GATEWAY_SECRET_ID = process.env.GATEWAY_SECRET_ID ?? 'seatlock/mockgw';
/** Read-only calls (order status) keep working this long after the admission expired. */
const READ_GRACE_S = 3600;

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
const JoinBody = z.object({ eventId: Id }).strict();

const json = (statusCode: number, body: unknown, headers: Record<string, string> = {}) => ({
  statusCode,
  headers: {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    'x-seatlock-region': process.env.AWS_REGION ?? 'local',
    ...headers,
  },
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

/**
 * Escrow forwarding (design §5.2): replay this request at the peer region with the same
 * token and idempotency key. One hop only (the peer won't forward again).
 */
async function forward(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const url = `${PEER_API}${e.rawPath}${e.rawQueryString ? `?${e.rawQueryString}` : ''}`;
  const pass = ['content-type', 'x-admission-token', 'idempotency-key', 'x-queue-ticket'];
  const headers: Record<string, string> = { [FWD]: deps.region };
  for (const h of pass) {
    const v = header(e, h);
    if (v) headers[h] = v;
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method: e.requestContext.http.method,
      headers,
      ...(e.body ? { body: rawBody(e) } : {}),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new AppError(
      503,
      'OWNER_REGION_UNAVAILABLE',
      'The region that owns these seats is not reachable; retry shortly',
      undefined,
      true,
    );
  }
  const out: Record<string, string> = {
    'content-type': res.headers.get('content-type') ?? 'application/json',
    'cache-control': 'no-store',
    'x-seatlock-region': res.headers.get('x-seatlock-region') ?? deps.peer?.region ?? 'peer',
    'x-seatlock-forwarded-by': deps.region,
  };
  for (const h of ['retry-after', 'idempotent-replay']) {
    const v = res.headers.get(h);
    if (v) out[h] = v;
  }
  return { statusCode: res.status, headers: out, body: await res.text() };
}

const canForward = (e: APIGatewayProxyEventV2) => MULTI && !!PEER_API && !header(e, FWD);

/** Requests about an existing hold/order run in the hold's region (single writer). */
async function mustForwardFor(
  e: APIGatewayProxyEventV2,
  region: string | undefined,
): Promise<boolean> {
  if (!canForward(e)) return false;
  if (region === undefined) return true; // not replicated here yet: the peer may have it
  if (region === deps.region) return false;
  return !(await peerTakenOverByMe());
}

/**
 * The buyer is whoever the waiting room admitted: identity comes from the signed
 * admission token (also pre-checked at the CloudFront edge), never from a header
 * the client chose.
 */
async function admitted(e: APIGatewayProxyEventV2, readOnly = false): Promise<AdmissionToken> {
  const token = header(e, 'x-admission-token');
  const a = token
    ? verifyAdmission(
        await deps.admissionKey(),
        token,
        Math.floor(deps.now() / 1000),
        readOnly ? READ_GRACE_S : 0,
      )
    : undefined;
  if (!a)
    throw new AppError(
      401,
      'ADMISSION_REQUIRED',
      'A valid x-admission-token from the waiting room is required',
    );
  return a;
}

async function route(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const key = e.routeKey;
  deps.webhookUrl = `https://${e.requestContext.domainName}/webhooks/payment`;

  if (key === 'GET /health') {
    // Route 53 drops a region from api.seatlock.link when this answers 503 (taken over).
    const fence = MULTI ? await fenceStatus(deps.ddb, deps.table, deps.region) : undefined;
    const takenOver = fence?.status === 'TAKEN_OVER';
    return json(
      takenOver ? 503 : 200,
      {
        ok: !takenOver,
        region: deps.region,
        version: process.env.SEATLOCK_VERSION,
        ...(fence
          ? {
              fence: {
                status: fence.status,
                validForMs: Math.max(0, fence.validUntil - Date.now()),
              },
            }
          : {}),
      },
      // The showcase site (seatlock.link) shows both regions' live status. Simple GET, no
      // credentials, so no preflight; only this read-only route is opened to it.
      { 'access-control-allow-origin': 'https://seatlock.link' },
    );
  }

  // ---- public, edge-cacheable event info -----------------------------------
  if (key === 'GET /events/{eventId}') {
    const eventId = Id.parse(e.pathParameters?.eventId);
    const r = await deps.ddb.send(
      new GetCommand({ TableName: deps.table, Key: { pk: eventPk(eventId), sk: META } }),
    );
    if (!r.Item) throw new AppError(404, 'EVENT_NOT_FOUND', 'No such event');
    const it = r.Item;
    return json(
      200,
      {
        eventId,
        name: it.name,
        mode: it.mode,
        capacity: it.capacity,
        pricePaise: it.price_paise,
        blockSize: it.block_size,
        blocks: it.n_blocks,
        saleOpensAt: iso(it.sale_open_at as number),
      },
      { 'cache-control': 'public, max-age=5' },
    );
  }

  // ---- waiting room ---------------------------------------------------------
  if (key === 'POST /queue/join') {
    const { eventId } = JoinBody.parse(parseJson(e));
    return json(201, await joinQueue(deps, eventId));
  }
  if (key === 'GET /queue/status') {
    const ticket = header(e, 'x-queue-ticket');
    if (!ticket) throw new AppError(401, 'TICKET_REQUIRED', 'x-queue-ticket header is required');
    return json(200, await queueStatus(deps, ticket));
  }

  // ---- gateway -> us ----------------------------------------------------------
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

  // ---- admitted buyers ----------------------------------------------------------
  if (key === 'POST /holds') {
    const a = await admitted(e);
    const idem = header(e, 'idempotency-key');
    if (!idem || !/^[A-Za-z0-9_-]{8,64}$/.test(idem)) {
      throw new AppError(
        400,
        'IDEMPOTENCY_KEY_REQUIRED',
        'Idempotency-Key header (8-64 chars) is required',
      );
    }
    const body = HoldBody.parse(parseJson(e));
    if (body.eventId !== a.eventId)
      throw new AppError(403, 'WRONG_EVENT', 'Admission is for a different event');
    const holdId = deriveHoldId(a.buyerId, idem);
    const res = await withIdempotency(
      { ddb: deps.ddb, table: deps.table, now: deps.now },
      `${a.buyerId}:${idem}`,
      stableHash(body),
      async () => {
        const common = {
          holdId,
          eventId: body.eventId,
          buyerId: a.buyerId,
          admissionNonce: a.nonce,
        };
        const hold = body.seats
          ? await createSeatHold(deps, { ...common, seats: body.seats })
          : await createGaHold(deps, { ...common, quantity: body.quantity! });
        return { status: 201, body: publicHold(hold) };
      },
    ).catch(async (err: unknown) => {
      // Seats owned by the other region, or this region's GA stock gone: let the owner decide.
      if (
        err instanceof AppError &&
        (err.code === 'NOT_OWNER' || err.code === 'SOLD_OUT') &&
        canForward(e)
      ) {
        return { forwarded: await forward(e) };
      }
      throw err;
    });
    if ('forwarded' in res) return res.forwarded;
    return json(res.status, res.body, res.replayed ? { 'idempotent-replay': 'true' } : {});
  }

  if (key === 'POST /orders') {
    const a = await admitted(e);
    const { holdId } = OrderBody.parse(parseJson(e));
    if (await mustForwardFor(e, (await getHold(deps, holdId))?.region)) return forward(e);
    return json(201, publicOrder(await createOrder(deps, holdId, a.buyerId)));
  }

  const orderId = e.pathParameters?.orderId;
  if (key === 'GET /orders/{orderId}' && orderId) {
    const a = await admitted(e, true);
    const o = /^[A-Za-z0-9]{1,48}$/.test(orderId) ? await getOrder(deps, orderId) : undefined;
    if (await mustForwardFor(e, o?.region)) return forward(e);
    if (!o || o.buyerId !== a.buyerId) throw new AppError(404, 'ORDER_NOT_FOUND', 'No such order');
    return json(200, publicOrder(o));
  }

  const holdId = e.pathParameters?.holdId;
  if ((key === 'GET /holds/{holdId}' || key === 'DELETE /holds/{holdId}') && holdId) {
    if (!/^[A-Za-z0-9]{1,40}$/.test(holdId))
      throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
    if (await mustForwardFor(e, (await getHold(deps, holdId))?.region)) return forward(e);
    if (key === 'GET /holds/{holdId}') {
      const a = await admitted(e, true);
      const h = await getHold(deps, holdId);
      if (!h || h.buyerId !== a.buyerId) throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
      return json(200, publicHold(h));
    }
    const a = await admitted(e, true);
    const h = await releaseHold(deps, holdId, 'CANCELLED', { buyerId: a.buyerId });
    return json(200, publicHold(h));
  }

  throw new AppError(404, 'NOT_FOUND', `No route ${key}`);
}

export async function handler(
  e: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    await refreshChaos(deps.ddb, deps.table, deps.region);
    return await route(e);
  } catch (err) {
    if (err instanceof AppError) {
      return json(
        err.status,
        { error: { code: err.code, message: err.message, details: err.details } },
        err.retryable ? { 'retry-after': '1' } : {},
      );
    }
    if (isTransientAwsError(err)) {
      // DynamoDB throttling / transient faults: the request did nothing durable (the
      // idempotency record is cleared), so the client may simply retry.
      return json(
        503,
        { error: { code: 'BUSY', message: 'Busy; retry shortly' } },
        { 'retry-after': '1' },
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

const TRANSIENT = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'TransactionConflictException',
  'TransactionInProgressException',
  'InternalServerError',
  'ServiceUnavailable',
]);

/** AWS SDK errors that mean "nothing happened, try again", not a bug. */
export function isTransientAwsError(err: unknown): boolean {
  const name = (err as { name?: string } | null)?.name;
  return typeof name === 'string' && TRANSIENT.has(name);
}
