/**
 * A fake card gateway with Razorpay/Stripe-like semantics, plus fault switches.
 * No real money. Merchant calls are authenticated with an API key; the buyer
 * pays with the intent's client secret; outcomes are reported by signed webhooks.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { cancellationReasons, isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import {
  NO_FAULTS,
  type Faults,
  type Intent,
  type Refund,
  type WebhookEvent,
  type WebhookType,
} from '@seatlock/shared/gateway-types';

export interface Delivery {
  url: string;
  event: WebhookEvent;
  delaySeconds: number;
}

export interface GatewayDeps {
  ddb: Doc;
  table: string;
  now: () => number;
  random?: () => number;
  /** Queues webhook deliveries (SQS in AWS, an array in tests). */
  enqueue: (deliveries: Delivery[]) => Promise<void>;
}

const META = 'META';
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const idFrom = (prefix: string, key: string) =>
  prefix +
  createHash('sha256')
    .update(key)
    .digest('base64url')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 20);

function toIntent(it: Record<string, unknown>): Intent {
  return {
    id: it.intent_id as string,
    orderId: it.order_id as string,
    amount: it.amount as number,
    currency: it.currency as string,
    status: it.status as Intent['status'],
    clientSecret: it.client_secret as string,
    createdAt: it.created_at as number,
    ...(it.captured_at ? { capturedAt: it.captured_at as number } : {}),
    ...(it.refund_id ? { refundId: it.refund_id as string } : {}),
  };
}

async function loadIntent(g: GatewayDeps, intentId: string) {
  const r = await g.ddb.send(
    new GetCommand({
      TableName: g.table,
      Key: { pk: `INTENT#${intentId}`, sk: META },
      ConsistentRead: true,
    }),
  );
  return r.Item;
}

export async function getFaults(g: GatewayDeps): Promise<Faults> {
  const r = await g.ddb.send(
    new GetCommand({
      TableName: g.table,
      Key: { pk: 'CONFIG', sk: 'FAULTS' },
      ConsistentRead: true,
    }),
  );
  return { ...NO_FAULTS, ...((r.Item?.faults as Partial<Faults>) ?? {}) };
}

export async function setFaults(g: GatewayDeps, faults: Partial<Faults>): Promise<Faults> {
  const merged = { ...NO_FAULTS, ...faults };
  await g.ddb.send(
    new PutCommand({
      TableName: g.table,
      Item: { pk: 'CONFIG', sk: 'FAULTS', faults: merged, updated_at: g.now() },
    }),
  );
  return merged;
}

/** Applies drop / duplicate / delay / reorder faults to one logical webhook. */
async function emit(g: GatewayDeps, url: string, type: WebhookType, data: WebhookEvent['data']) {
  const f = await getFaults(g);
  const rnd = g.random ?? Math.random;
  const event: WebhookEvent = {
    id: `evt_${randomUUID().replace(/-/g, '')}`,
    type,
    created: g.now(),
    data,
  };
  if (rnd() < f.dropRate) return;
  const copies = 1 + Math.max(0, Math.min(5, f.duplicateCopies));
  const deliveries: Delivery[] = [];
  for (let i = 0; i < copies; i++) {
    const jitter =
      f.reorderWindowSeconds > 0 ? Math.floor(rnd() * (f.reorderWindowSeconds + 1)) : 0;
    deliveries.push({
      url,
      event:
        i > 0 && f.duplicateNewIds
          ? { ...event, id: `evt_${randomUUID().replace(/-/g, '')}` }
          : event,
      delaySeconds: Math.min(900, Math.max(0, f.webhookDelaySeconds + jitter)),
    });
  }
  await g.enqueue(deliveries);
}

// --------------------------------------------------------------------------
// Merchant API
// --------------------------------------------------------------------------

export interface CreateIntentInput {
  orderId: string;
  amount: number;
  currency: string;
  webhookUrl: string;
}

/** Idempotent on the merchant's Idempotency-Key: the same key always returns the same intent. */
export async function createIntent(
  g: GatewayDeps,
  input: CreateIntentInput,
  idempotencyKey: string,
): Promise<Intent> {
  if (!Number.isInteger(input.amount) || input.amount <= 0)
    throw new AppError(400, 'BAD_AMOUNT', 'amount must be a positive integer (minor units)');
  const id = idFrom('pi_', `intent:${idempotencyKey}`);
  const now = g.now();
  const item = {
    pk: `INTENT#${id}`,
    sk: META,
    type: 'INTENT',
    intent_id: id,
    order_id: input.orderId,
    amount: input.amount,
    currency: input.currency,
    webhook_url: input.webhookUrl,
    status: 'REQUIRES_PAYMENT',
    client_secret: `${id}_secret_${randomBytes(12).toString('base64url')}`,
    idempotency_key: idempotencyKey,
    created_at: now,
    gsi1pk: `DAY#${day(now)}`,
    gsi1sk: now,
  };
  try {
    await g.ddb.send(
      new PutCommand({
        TableName: g.table,
        Item: item,
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
    return toIntent(item);
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const existing = (await loadIntent(g, id))!;
    if (existing.order_id !== input.orderId || existing.amount !== input.amount) {
      throw new AppError(
        422,
        'IDEMPOTENCY_KEY_REUSED',
        'Idempotency-Key reused with different parameters',
      );
    }
    return toIntent(existing);
  }
}

export async function getIntent(g: GatewayDeps, intentId: string): Promise<Intent> {
  const it = await loadIntent(g, intentId);
  if (!it) throw new AppError(404, 'INTENT_NOT_FOUND', 'No such intent');
  return toIntent(it);
}

/** Cancels an unpaid intent. A captured intent can't be cancelled (409 ALREADY_CAPTURED). */
export async function cancelIntent(g: GatewayDeps, intentId: string): Promise<Intent> {
  try {
    const r = await g.ddb.send(
      new UpdateCommand({
        TableName: g.table,
        Key: { pk: `INTENT#${intentId}`, sk: META },
        UpdateExpression: 'SET #st = :c, cancelled_at = :now',
        ConditionExpression: '#st = :rp',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':c': 'CANCELLED',
          ':rp': 'REQUIRES_PAYMENT',
          ':now': g.now(),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    return toIntent(r.Attributes!);
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    const it = await getIntent(g, intentId);
    if (it.status === 'CANCELLED') return it;
    throw new AppError(409, 'ALREADY_CAPTURED', 'Intent was already paid', it);
  }
}

/** Buyer pays. Captures at most once; repeated pays of a captured intent are no-ops. */
export async function pay(g: GatewayDeps, intentId: string, clientSecret: string): Promise<Intent> {
  const it = await loadIntent(g, intentId);
  if (!it || it.client_secret !== clientSecret)
    throw new AppError(404, 'INTENT_NOT_FOUND', 'No such intent');
  const intent = toIntent(it);
  if (intent.status === 'CANCELLED')
    throw new AppError(409, 'INTENT_CANCELLED', 'This payment was cancelled (hold expired)');
  if (intent.status !== 'REQUIRES_PAYMENT') return intent;

  const f = await getFaults(g);
  const rnd = g.random ?? Math.random;
  const data = {
    intentId,
    orderId: intent.orderId,
    amount: intent.amount,
    currency: intent.currency,
  };
  if (rnd() < f.failPaymentRate) {
    await emit(g, it.webhook_url as string, 'payment.failed', data);
    throw new AppError(402, 'PAYMENT_DECLINED', 'Card declined (simulated); try again');
  }

  let captured: Intent;
  try {
    const r = await g.ddb.send(
      new UpdateCommand({
        TableName: g.table,
        Key: { pk: `INTENT#${intentId}`, sk: META },
        UpdateExpression: 'SET #st = :cap, captured_at = :now',
        ConditionExpression: '#st = :rp',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':cap': 'CAPTURED',
          ':rp': 'REQUIRES_PAYMENT',
          ':now': g.now(),
        },
        ReturnValues: 'ALL_NEW',
      }),
    );
    captured = toIntent(r.Attributes!);
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err;
    return getIntent(g, intentId); // a concurrent pay won, or it was cancelled
  }
  await emit(g, it.webhook_url as string, 'payment.captured', data);
  if (rnd() < f.payTimeoutRate) {
    throw new AppError(
      504,
      'GATEWAY_TIMEOUT',
      'Upstream timeout (simulated, after capture)',
      undefined,
      true,
    );
  }
  return captured;
}

/** Full refund of a captured intent; idempotent on the merchant's Idempotency-Key. */
export async function createRefund(
  g: GatewayDeps,
  intentId: string,
  idempotencyKey: string,
): Promise<Refund> {
  const id = idFrom('rf_', `refund:${idempotencyKey}`);
  const existing = await g.ddb.send(
    new GetCommand({
      TableName: g.table,
      Key: { pk: `REFUND#${id}`, sk: META },
      ConsistentRead: true,
    }),
  );
  if (existing.Item) {
    if (existing.Item.intent_id !== intentId)
      throw new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key reused');
    return existing.Item.refund as Refund;
  }
  const it = await loadIntent(g, intentId);
  if (!it) throw new AppError(404, 'INTENT_NOT_FOUND', 'No such intent');
  const now = g.now();
  const refund: Refund = {
    id,
    intentId,
    orderId: it.order_id as string,
    amount: it.amount as number,
    status: 'PROCESSED',
    createdAt: now,
  };
  try {
    await g.ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: g.table,
              Item: { pk: `REFUND#${id}`, sk: META, type: 'REFUND', intent_id: intentId, refund },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          {
            Update: {
              TableName: g.table,
              Key: { pk: `INTENT#${intentId}`, sk: META },
              UpdateExpression: 'SET #st = :ref, refund_id = :rid, refunded_at = :now',
              ConditionExpression: '#st = :cap',
              ExpressionAttributeNames: { '#st': 'status' },
              ExpressionAttributeValues: {
                ':ref': 'REFUNDED',
                ':cap': 'CAPTURED',
                ':rid': id,
                ':now': now,
              },
            },
          },
        ],
      }),
    );
  } catch (err) {
    const reasons = cancellationReasons(err);
    if (!reasons) throw err;
    if (reasons[0] === 'ConditionalCheckFailed') return createRefund(g, intentId, idempotencyKey);
    const cur = toIntent(it);
    if (cur.status === 'REFUNDED')
      throw new AppError(409, 'ALREADY_REFUNDED', 'Intent already refunded', {
        refundId: cur.refundId,
      });
    throw new AppError(409, 'NOT_CAPTURED', 'Only captured payments can be refunded');
  }
  await emit(g, it.webhook_url as string, 'refund.processed', {
    intentId,
    orderId: refund.orderId,
    amount: refund.amount,
    currency: it.currency as string,
    refundId: id,
  });
  return refund;
}

export async function getRefund(g: GatewayDeps, refundId: string): Promise<Refund> {
  const r = await g.ddb.send(
    new GetCommand({
      TableName: g.table,
      Key: { pk: `REFUND#${refundId}`, sk: META },
      ConsistentRead: true,
    }),
  );
  if (!r.Item) throw new AppError(404, 'REFUND_NOT_FOUND', 'No such refund');
  return r.Item.refund as Refund;
}

/** All intents created in [fromMs, toMs] (the "settlement report" the reconciler reads). */
export async function listPayments(
  g: GatewayDeps,
  fromMs: number,
  toMs: number,
): Promise<Intent[]> {
  const out: Intent[] = [];
  for (let d = Date.parse(day(fromMs)); d <= toMs; d += 86_400_000) {
    let start: Record<string, unknown> | undefined;
    do {
      const r = await g.ddb.send(
        new QueryCommand({
          TableName: g.table,
          IndexName: 'gsi1',
          KeyConditionExpression: 'gsi1pk = :d AND gsi1sk BETWEEN :a AND :b',
          ExpressionAttributeValues: { ':d': `DAY#${day(d)}`, ':a': fromMs, ':b': toMs },
          ExclusiveStartKey: start,
        }),
      );
      for (const k of r.Items ?? []) {
        const it = await loadIntent(g, (k.pk as string).slice('INTENT#'.length));
        if (it) out.push(toIntent(it));
      }
      start = r.LastEvaluatedKey;
    } while (start);
  }
  return out;
}
