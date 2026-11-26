/**
 * Booking saga as a DynamoDB state machine (ADR-0004, design §6).
 *
 *   PENDING_PAYMENT --captured & hold HELD--> CONFIRMED   (seats SOLD, ticket issued)
 *   PENDING_PAYMENT --hold expiring, unpaid--> EXPIRED    (intent cancelled at gateway)
 *   PENDING_PAYMENT | EXPIRED --captured but hold gone--> REFUND_REQUESTED --> REFUNDED
 *
 * Every transition is a conditional write from the expected state, so duplicate,
 * late and reordered webhooks are no-ops: exactly-once *effects* over at-least-once
 * delivery (G3). Anything captured that can't become a ticket is refunded (G4).
 */
import {
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { cancellationReasons, isConditionalCheckFailed } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import type { Intent, WebhookEvent } from '@seatlock/shared/gateway-types';
import { META, eventPk, holdPk, seatPk, seatSk } from '@seatlock/shared/keys';
import { getHold, type BookingDeps, type Hold } from '../holds.js';
import type { PaymentGateway } from './gateway-client.js';
import { signTicket } from './tickets.js';

type TxItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export type OrderState =
  'PENDING_PAYMENT' | 'CONFIRMED' | 'EXPIRED' | 'REFUND_REQUESTED' | 'REFUNDED';

export interface Order {
  orderId: string;
  holdId: string;
  eventId: string;
  buyerId: string;
  region: string;
  state: OrderState;
  amount: number;
  currency: string;
  intentId?: string;
  clientSecret?: string;
  createdAt: number;
  holdExpiresAt: number;
  confirmedAt?: number;
  ticket?: string;
  refundIntentId?: string;
  refundReason?: string;
  refundId?: string;
  lastPaymentError?: string;
}

export interface RefundRequest {
  orderId: string;
  intentId: string;
  reason: string;
}

export interface PaymentDeps extends BookingDeps {
  gateway: PaymentGateway;
  /** Starts the (durable, idempotent) refund workflow: Step Functions in AWS. */
  startRefund: (r: RefundRequest) => Promise<void>;
  ticketKey: () => Promise<string>;
  /** Base URL where the gateway should POST webhooks for this region. */
  webhookUrl: string;
  defaultPricePaise?: number;
}

export const orderIdFor = (holdId: string) => `O${holdId}`;
const orderPk = (orderId: string) => `ORDER#${orderId}`;
const ticketPk = (orderId: string) => `TICKET#${orderId}`;

function toOrder(it: Record<string, unknown>): Order {
  const o: Order = {
    orderId: it.order_id as string,
    holdId: it.hold_id as string,
    eventId: it.event_id as string,
    buyerId: it.buyer_id as string,
    region: it.region as string,
    state: it.state as OrderState,
    amount: it.amount as number,
    currency: it.currency as string,
    createdAt: it.created_at as number,
    holdExpiresAt: it.hold_expires_at as number,
  };
  for (const [k, a] of [
    ['intentId', 'intent_id'],
    ['clientSecret', 'client_secret'],
    ['confirmedAt', 'confirmed_at'],
    ['ticket', 'ticket'],
    ['refundIntentId', 'refund_intent_id'],
    ['refundReason', 'refund_reason'],
    ['refundId', 'refund_id'],
    ['lastPaymentError', 'last_payment_error'],
  ] as const) {
    if (it[a] !== undefined) (o as unknown as Record<string, unknown>)[k] = it[a];
  }
  return o;
}

export async function getOrder(d: BookingDeps, orderId: string): Promise<Order | undefined> {
  const r = await d.ddb.send(
    new GetCommand({
      TableName: d.table,
      Key: { pk: orderPk(orderId), sk: META },
      ConsistentRead: true,
    }),
  );
  return r.Item ? toOrder(r.Item) : undefined;
}

async function eventPrice(d: PaymentDeps, eventId: string): Promise<number> {
  const r = await d.ddb.send(
    new GetCommand({ TableName: d.table, Key: { pk: eventPk(eventId), sk: META } }),
  );
  return (r.Item?.price_paise as number | undefined) ?? d.defaultPricePaise ?? 100_000;
}

// --------------------------------------------------------------------------
// Create order (+ payment intent)
// --------------------------------------------------------------------------

/** One order per hold; safe to call repeatedly (each step is idempotent). */
export async function createOrder(d: PaymentDeps, holdId: string, buyerId: string): Promise<Order> {
  const hold = await getHold(d, holdId);
  if (!hold || hold.buyerId !== buyerId) throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
  const orderId = orderIdFor(holdId);
  let order = await getOrder(d, orderId);

  if (!order) {
    if (hold.status !== 'HELD' || hold.expiresAt <= d.now()) {
      throw new AppError(409, 'HOLD_EXPIRED', 'The hold has expired or was released');
    }
    const units = hold.kind === 'GA' ? (hold.ga?.quantity ?? 0) : hold.seats.length;
    const now = d.now();
    const item = {
      pk: orderPk(orderId),
      sk: META,
      type: 'ORDER',
      order_id: orderId,
      hold_id: holdId,
      event_id: hold.eventId,
      buyer_id: buyerId,
      region: d.region,
      state: 'PENDING_PAYMENT',
      amount: units * (await eventPrice(d, hold.eventId)),
      currency: 'INR',
      created_at: now,
      hold_expires_at: hold.expiresAt,
    };
    try {
      await d.ddb.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: d.table,
                Item: item,
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Update: {
                TableName: d.table,
                Key: { pk: holdPk(holdId), sk: META },
                UpdateExpression: 'SET order_id = :o',
                ConditionExpression:
                  '#st = :held AND (attribute_not_exists(order_id) OR order_id = :o)',
                ExpressionAttributeNames: { '#st': 'status' },
                ExpressionAttributeValues: { ':o': orderId, ':held': 'HELD' },
              },
            },
          ],
        }),
      );
      order = toOrder(item);
    } catch (err) {
      const reasons = cancellationReasons(err);
      if (!reasons) throw err;
      order = await getOrder(d, orderId);
      if (!order) throw new AppError(409, 'HOLD_EXPIRED', 'The hold has expired or was released');
    }
  }

  if (order.state === 'PENDING_PAYMENT' && !order.intentId) {
    const intent = await d.gateway.createIntent(
      { orderId, amount: order.amount, currency: order.currency, webhookUrl: d.webhookUrl },
      `intent-${orderId}`,
    );
    await d.ddb.send(
      new UpdateCommand({
        TableName: d.table,
        Key: { pk: orderPk(orderId), sk: META },
        UpdateExpression: 'SET intent_id = :i, client_secret = :s',
        ConditionExpression: 'attribute_not_exists(intent_id) OR intent_id = :i',
        ExpressionAttributeValues: { ':i': intent.id, ':s': intent.clientSecret },
      }),
    );
    order = { ...order, intentId: intent.id, clientSecret: intent.clientSecret };
  }
  return order;
}

// --------------------------------------------------------------------------
// Payment outcomes
// --------------------------------------------------------------------------

export type CaptureOutcome = 'CONFIRMED' | 'ALREADY_CONFIRMED' | 'REFUNDING' | 'UNMATCHED';

/**
 * A payment for `orderId` was captured. Confirms the booking if its hold is still
 * HELD; otherwise refunds. Idempotent and order-independent.
 */
export async function onCaptured(
  d: PaymentDeps,
  orderId: string,
  intent: Pick<Intent, 'id' | 'amount'>,
): Promise<CaptureOutcome> {
  const order = await getOrder(d, orderId);
  if (!order) {
    console.error(JSON.stringify({ msg: 'UNMATCHED capture', orderId, intentId: intent.id }));
    return 'UNMATCHED'; // reconciler flags it
  }
  if (order.state === 'CONFIRMED') {
    if (order.intentId === intent.id) return 'ALREADY_CONFIRMED';
    await requestRefund(d, order, intent.id, 'EXTRA_PAYMENT');
    return 'REFUNDING';
  }
  if (order.state === 'REFUND_REQUESTED' || order.state === 'REFUNDED') {
    if (order.refundIntentId !== intent.id)
      await requestRefund(d, order, intent.id, 'EXTRA_PAYMENT');
    return 'REFUNDING';
  }
  if (intent.amount !== order.amount) {
    await requestRefund(d, order, intent.id, 'AMOUNT_MISMATCH');
    return 'REFUNDING';
  }
  if (order.state === 'PENDING_PAYMENT') {
    const hold = await getHold(d, order.holdId);
    if (hold && hold.status === 'HELD' && (await confirm(d, order, hold, intent.id)))
      return 'CONFIRMED';
    const again = await getOrder(d, orderId);
    if (again?.state === 'CONFIRMED' && again.intentId === intent.id) return 'ALREADY_CONFIRMED';
  }
  await requestRefund(d, order, intent.id, 'HOLD_NOT_AVAILABLE');
  return 'REFUNDING';
}

/** One transaction: order CONFIRMED, hold SOLD, seats SOLD, ticket issued. */
async function confirm(
  d: PaymentDeps,
  order: Order,
  hold: Hold,
  intentId: string,
): Promise<boolean> {
  const now = d.now();
  const ticket = signTicket(await d.ticketKey(), {
    orderId: order.orderId,
    eventId: order.eventId,
    buyerId: order.buyerId,
    seats: hold.seats.map(({ block, seat }) => ({ block, seat })),
    ...(hold.ga ? { quantity: hold.ga.quantity } : {}),
    issuedAt: now,
  });
  const items: TxItem[] = [
    {
      Update: {
        TableName: d.table,
        Key: { pk: orderPk(order.orderId), sk: META },
        UpdateExpression:
          'SET #state = :c, intent_id = :i, confirmed_at = :now, ticket = :t, confirmed_mode = :mode',
        ConditionExpression: '#state = :p AND (attribute_not_exists(intent_id) OR intent_id = :i)',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':c': 'CONFIRMED',
          ':p': 'PENDING_PAYMENT',
          ':i': intentId,
          ':now': now,
          ':t': ticket,
          ':mode': 'SINGLE_REGION',
        },
      },
    },
    {
      Update: {
        TableName: d.table,
        Key: { pk: holdPk(hold.holdId), sk: META },
        UpdateExpression: 'SET #st = :sold, sold_at = :now REMOVE gsi1pk, gsi1sk',
        ConditionExpression: '#st = :held AND order_id = :o',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':sold': 'SOLD',
          ':held': 'HELD',
          ':now': now,
          ':o': order.orderId,
        },
      },
    },
    ...hold.seats.map((s): TxItem => ({
      Update: {
        TableName: d.table,
        Key: { pk: seatPk(hold.eventId, s.block), sk: seatSk(s.seat, s.epoch) },
        UpdateExpression: 'SET #st = :sold, order_id = :o',
        ConditionExpression: '#st = :held AND hold_id = :h',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':sold': 'SOLD',
          ':held': 'HELD',
          ':h': hold.holdId,
          ':o': order.orderId,
        },
      },
    })),
    {
      Put: {
        TableName: d.table,
        Item: {
          pk: ticketPk(order.orderId),
          sk: META,
          type: 'TICKET',
          order_id: order.orderId,
          ticket,
          issued_at: now,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      },
    },
  ];
  try {
    await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
    return true;
  } catch (err) {
    if (!cancellationReasons(err)) throw err;
    return false;
  }
}

/** Moves the order to REFUND_REQUESTED (if not already) and starts the refund workflow. */
export async function requestRefund(
  d: PaymentDeps,
  order: Order,
  intentId: string,
  reason: string,
): Promise<void> {
  const extra = reason === 'EXTRA_PAYMENT';
  if (!extra) {
    try {
      await d.ddb.send(
        new UpdateCommand({
          TableName: d.table,
          Key: { pk: orderPk(order.orderId), sk: META },
          UpdateExpression:
            'SET #state = :rr, refund_intent_id = :i, refund_reason = :r, refund_requested_at = :now',
          ConditionExpression: '#state IN (:p, :e)',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':rr': 'REFUND_REQUESTED',
            ':p': 'PENDING_PAYMENT',
            ':e': 'EXPIRED',
            ':i': intentId,
            ':r': reason,
            ':now': d.now(),
          },
        }),
      );
    } catch (err) {
      if (!isConditionalCheckFailed(err)) throw err;
      const cur = await getOrder(d, order.orderId);
      if (cur?.state === 'CONFIRMED' && cur.intentId === intentId) return; // raced with a confirm of this payment
    }
  }
  await d.startRefund({ orderId: order.orderId, intentId, reason });
}

/** Called by the refund workflow once the gateway has processed the refund. */
export async function markRefunded(
  d: BookingDeps,
  orderId: string,
  intentId: string,
  refundId: string,
): Promise<void> {
  try {
    await d.ddb.send(
      new UpdateCommand({
        TableName: d.table,
        Key: { pk: orderPk(orderId), sk: META },
        UpdateExpression: 'SET #state = :done, refund_id = :rid, refunded_at = :now',
        ConditionExpression: '#state = :rr AND refund_intent_id = :i',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':done': 'REFUNDED',
          ':rr': 'REFUND_REQUESTED',
          ':i': intentId,
          ':rid': refundId,
          ':now': d.now(),
        },
      }),
    );
  } catch (err) {
    if (!isConditionalCheckFailed(err)) throw err; // already REFUNDED, or a refund of an extra payment
  }
}

async function onPaymentFailed(d: BookingDeps, orderId: string): Promise<void> {
  await d.ddb
    .send(
      new UpdateCommand({
        TableName: d.table,
        Key: { pk: orderPk(orderId), sk: META },
        UpdateExpression: 'SET last_payment_error = :e',
        ConditionExpression: '#state = :p',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':e': 'DECLINED', ':p': 'PENDING_PAYMENT' },
      }),
    )
    .catch((err: unknown) => {
      if (!isConditionalCheckFailed(err)) throw err; // late "failed" after a capture: ignore
    });
}

/**
 * Applies one webhook. Event-id dedupe only saves work; correctness comes from the
 * conditional transitions, so a duplicate with a *new* id is still harmless.
 */
export async function handleWebhook(d: PaymentDeps, evt: WebhookEvent): Promise<string> {
  const seen = await d.ddb.send(
    new GetCommand({ TableName: d.table, Key: { pk: `PAYEVT#${evt.id}`, sk: META } }),
  );
  if (seen.Item) return 'DUPLICATE';

  let outcome: string;
  switch (evt.type) {
    case 'payment.captured':
      outcome = await onCaptured(d, evt.data.orderId, {
        id: evt.data.intentId,
        amount: evt.data.amount,
      });
      break;
    case 'payment.failed':
      await onPaymentFailed(d, evt.data.orderId);
      outcome = 'RECORDED_FAILURE';
      break;
    case 'refund.processed':
      await markRefunded(d, evt.data.orderId, evt.data.intentId, evt.data.refundId ?? 'unknown');
      outcome = 'REFUNDED';
      break;
    default:
      outcome = 'IGNORED';
  }
  await d.ddb.send(
    new PutCommand({
      TableName: d.table,
      Item: {
        pk: `PAYEVT#${evt.id}`,
        sk: META,
        type: 'PAYEVT',
        event_type: evt.type,
        outcome,
        ttl: Math.floor(d.now() / 1000) + 30 * 86400,
      },
    }),
  );
  return outcome;
}

// --------------------------------------------------------------------------
// Before a hold is released (expiry or buyer cancel)
// --------------------------------------------------------------------------

/**
 * Settles the hold's order with the gateway *before* the seats go back on sale:
 * a missed capture webhook is caught here (sweeper polls the gateway), and an
 * unpaid intent is cancelled so it can't be paid after the seats are released.
 * Returns true if the hold may now be released.
 */
export async function settleBeforeRelease(d: PaymentDeps, hold: Hold): Promise<boolean> {
  if (!hold.orderId) return true;
  const order = await getOrder(d, hold.orderId);
  if (!order || order.state !== 'PENDING_PAYMENT') return true;
  if (order.intentId) {
    let intent: Intent;
    try {
      intent = await d.gateway.cancelIntent(order.intentId);
    } catch (err) {
      if (err instanceof AppError && err.code === 'ALREADY_CAPTURED') {
        const paid = err.details as Intent;
        const outcome = await onCaptured(d, order.orderId, { id: paid.id, amount: paid.amount });
        return outcome !== 'CONFIRMED' && outcome !== 'ALREADY_CONFIRMED';
      }
      throw err; // gateway unreachable: don't release yet, retry next sweep
    }
    if (intent.status !== 'CANCELLED') return false;
  }
  await d.ddb
    .send(
      new UpdateCommand({
        TableName: d.table,
        Key: { pk: orderPk(order.orderId), sk: META },
        UpdateExpression: 'SET #state = :e, expired_at = :now',
        ConditionExpression: '#state = :p',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: { ':e': 'EXPIRED', ':p': 'PENDING_PAYMENT', ':now': d.now() },
      }),
    )
    .catch((err: unknown) => {
      if (!isConditionalCheckFailed(err)) throw err;
    });
  return true;
}
