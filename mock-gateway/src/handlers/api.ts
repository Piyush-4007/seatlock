import { SendMessageBatchCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { makeDocClient } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { gatewayKeys } from '@seatlock/shared/secrets';
import {
  cancelIntent,
  createIntent,
  createRefund,
  getFaults,
  getIntent,
  getRefund,
  listPayments,
  pay,
  setFaults,
  type Delivery,
  type GatewayDeps,
} from '../gateway.js';

const sqs = new SQSClient({});
const QUEUE_URL = process.env.DELIVERY_QUEUE_URL!;
const SECRET_ID = process.env.GATEWAY_SECRET_ID ?? 'seatlock/mockgw';

const g: GatewayDeps = {
  ddb: makeDocClient({ region: process.env.AWS_REGION }),
  table: process.env.GATEWAY_TABLE ?? 'seatlock-mockgw',
  now: () => Date.now(),
  enqueue: async (deliveries: Delivery[]) => {
    for (let i = 0; i < deliveries.length; i += 10) {
      const batch = deliveries.slice(i, i + 10);
      const r = await sqs.send(
        new SendMessageBatchCommand({
          QueueUrl: QUEUE_URL,
          Entries: batch.map((d, j) => ({
            Id: String(j),
            MessageBody: JSON.stringify(d),
            DelaySeconds: d.delaySeconds,
          })),
        }),
      );
      if (r.Failed?.length) throw new Error(`enqueue failed: ${JSON.stringify(r.Failed)}`);
    }
  },
};

const Id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
const CreateIntentBody = z
  .object({
    orderId: Id,
    amount: z.number().int().positive(),
    currency: z.string().length(3),
    webhookUrl: z.string().url(),
  })
  .strict();
const PayBody = z.object({ clientSecret: z.string().min(10).max(200) }).strict();
const RefundBody = z.object({ intentId: Id }).strict();
const FaultsBody = z
  .object({
    webhookDelaySeconds: z.number().int().min(0).max(900),
    reorderWindowSeconds: z.number().int().min(0).max(900),
    duplicateCopies: z.number().int().min(0).max(5),
    duplicateNewIds: z.boolean(),
    dropRate: z.number().min(0).max(1),
    failPaymentRate: z.number().min(0).max(1),
    payTimeoutRate: z.number().min(0).max(1),
  })
  .partial()
  .strict();

const json = (statusCode: number, body: unknown) => ({
  statusCode,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const header = (e: APIGatewayProxyEventV2, n: string) =>
  e.headers?.[n] ?? e.headers?.[n.toLowerCase()];
const body = (e: APIGatewayProxyEventV2): unknown => {
  try {
    return JSON.parse(
      e.body ? (e.isBase64Encoded ? Buffer.from(e.body, 'base64').toString() : e.body) : '',
    );
  } catch {
    throw new AppError(400, 'BAD_JSON', 'Body must be JSON');
  }
};

async function requireMerchant(e: APIGatewayProxyEventV2) {
  const { apiKey } = await gatewayKeys(SECRET_ID);
  const got = header(e, 'x-api-key') ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(apiKey);
  if (a.length !== b.length || !timingSafeEqual(a, b))
    throw new AppError(401, 'UNAUTHORIZED', 'Bad API key');
}
function idemKey(e: APIGatewayProxyEventV2) {
  const k = header(e, 'idempotency-key');
  if (!k || !/^[A-Za-z0-9_:-]{8,120}$/.test(k))
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key required');
  return k;
}

async function route(e: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const id = e.pathParameters?.id ?? '';
  switch (e.routeKey) {
    case 'POST /v1/intents/{id}/pay': // buyer-facing: authenticated by the client secret
      return json(200, await pay(g, id, PayBody.parse(body(e)).clientSecret));
    case 'POST /v1/intents':
      await requireMerchant(e);
      return json(200, await createIntent(g, CreateIntentBody.parse(body(e)), idemKey(e)));
    case 'GET /v1/intents/{id}':
      await requireMerchant(e);
      return json(200, await getIntent(g, id));
    case 'POST /v1/intents/{id}/cancel':
      await requireMerchant(e);
      return json(200, await cancelIntent(g, id));
    case 'POST /v1/refunds':
      await requireMerchant(e);
      return json(200, await createRefund(g, RefundBody.parse(body(e)).intentId, idemKey(e)));
    case 'GET /v1/refunds/{id}':
      await requireMerchant(e);
      return json(200, await getRefund(g, id));
    case 'GET /v1/payments': {
      await requireMerchant(e);
      const from = Number(e.queryStringParameters?.from);
      const to = Number(e.queryStringParameters?.to ?? Date.now());
      if (
        !Number.isFinite(from) ||
        !Number.isFinite(to) ||
        to < from ||
        to - from > 7 * 86_400_000
      ) {
        throw new AppError(400, 'BAD_RANGE', 'from/to epoch ms, at most 7 days');
      }
      return json(200, { payments: await listPayments(g, from, to) });
    }
    case 'GET /v1/admin/faults':
      await requireMerchant(e);
      return json(200, await getFaults(g));
    case 'PUT /v1/admin/faults':
      await requireMerchant(e);
      return json(200, await setFaults(g, FaultsBody.parse(body(e))));
    default:
      throw new AppError(404, 'NOT_FOUND', `No route ${e.routeKey}`);
  }
}

export async function handler(
  e: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> {
  try {
    return await route(e);
  } catch (err) {
    if (err instanceof AppError)
      return json(err.status, {
        error: { code: err.code, message: err.message, details: err.details },
      });
    if (err instanceof z.ZodError)
      return json(400, { error: { code: 'VALIDATION', details: err.issues } });
    console.error(JSON.stringify({ msg: 'unhandled', route: e.routeKey, err: String(err) }));
    return json(500, { error: { code: 'INTERNAL' } });
  }
}
