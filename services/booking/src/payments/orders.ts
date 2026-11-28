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
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { cancellationReasons, isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import type { Intent, WebhookEvent } from '@seatlock/shared/gateway-types';
import { META, blockPrefix, epochOf, eventPk, holdPk, seatPk, seatSk } from '@seatlock/shared/keys';
import {
  currentBlock,
  assertFence,
  eventConsistency,
  getHold,
  type BookingDeps,
  type Hold,
} from '../holds.js';
import type { PaymentGateway } from './gateway-client.js';
import { signTicket } from './tickets.js';

type TxItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export type OrderState =
  | 'PENDING_PAYMENT'
  /** Escrow: SOLD written locally, waiting until the peer replica has it (design §5.6). */
  | 'CONFIRMING'
  | 'CONFIRMED'
  | 'EXPIRED'
  | 'REFUND_REQUESTED'
  | 'REFUNDED';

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
  /**
   * Escrow (Sprint 4): the other selling region. Present => replicate-before-confirm:
   * a buyer is told CONFIRMED only once the peer replica shows the sale.
   */
  peer?: {
    region: string;
    ddb: Doc;
    /** True when this region has taken over the peer's slot (peer considered dead). */
    heldByMe: () => Promise<boolean>;
    /** True while this region still holds its OWN slot at the witness. */
    ownSlotMine: () => Promise<boolean>;
  };
  /** How long to wait for replication before giving up for now (retried later). */
  replicationWaitMs?: number;
  /** Drills only (src/chaos.ts): act as if the peer replica lags this many ms behind. */
  simulatedReplicationLagMs?: () => number;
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
  if (order.state === 'CONFIRMING' && order.intentId === intent.id) {
    await finishConfirm(d, order);
    return 'CONFIRMED';
  }
  if (order.state === 'CONFIRMED' || order.state === 'CONFIRMING') {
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
    if (again?.state === 'CONFIRMING' && again.intentId === intent.id) {
      await finishConfirm(d, again);
      return 'CONFIRMED';
    }
    if (again?.state === 'CONFIRMED' && again.intentId === intent.id) return 'ALREADY_CONFIRMED';
  }
  await requestRefund(d, order, intent.id, 'HOLD_NOT_AVAILABLE');
  return 'REFUNDING';
}

/**
 * One transaction: order CONFIRMED (or CONFIRMING under escrow), hold SOLD, seats SOLD,
 * ticket issued. Under escrow it also checks this region's fence and that every seat's
 * block is still ours at the hold's epoch; otherwise the payment is refunded.
 */
async function confirm(
  d: PaymentDeps,
  order: Order,
  hold: Hold,
  intentId: string,
): Promise<boolean> {
  const now = d.now();
  const consistency = await eventConsistency(d, hold.eventId);
  const naive = consistency === 'NAIVE';
  // B1 (SINGLE): one primary region, no wait for the standby: confirmed at once.
  const escrow = !!d.peer && consistency === 'ESCROW';
  if (escrow) {
    for (const s of hold.seats) {
      const o = await currentBlock(d, hold.eventId, s.block);
      if (o.owner !== d.region || o.superseded || o.epoch !== s.epoch) return false; // block moved: refund
    }
  }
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
          ':c': escrow ? 'CONFIRMING' : 'CONFIRMED',
          ':p': 'PENDING_PAYMENT',
          ':i': intentId,
          ':now': now,
          ':t': ticket,
          ':mode': naive ? 'NAIVE' : escrow ? 'PENDING_REPLICATION' : 'SINGLE_REGION',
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
  if (escrow && d.fencing) await assertFence(d);
  try {
    await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (err) {
    const reasons = cancellationReasons(err);
    if (!reasons) throw err;
    return false;
  }
  if (escrow) await finishConfirm(d, { ...order, intentId, confirmedAt: now });
  return true;
}

/**
 * Replicate-before-confirm (design §5.6): the buyer is told CONFIRMED only after the
 * peer region's replica shows the order and every seat SOLD to it. Then a survivor can
 * never resell a seat whose sale a buyer was told about. If the peer is gone and this
 * region already holds its slot, there is no second writer: confirm as DEGRADED.
 * Otherwise throw a retryable error (the webhook is redelivered and we try again).
 */
export async function finishConfirm(d: PaymentDeps, order: Order): Promise<void> {
  if (!d.peer) return;
  // The caller's copy may predate the CONFIRMING write (no confirmedAt): use the stored one.
  if (order.confirmedAt === undefined) order = (await getOrder(d, order.orderId)) ?? order;
  const hold = await getHold(d, order.holdId);
  if (!hold) throw new AppError(500, 'HOLD_MISSING', `hold ${order.holdId} missing`);
  // Real elapsed time (not the business clock): this is a wait, not a business deadline.
  // Short: waiting here holds a worker slot. A longer wait happens in SQS (free), with
  // backoff (handlers/webhook-worker.ts). Sprint 5 lag drill: 8 s here capped confirms.
  const deadline = Date.now() + (d.replicationWaitMs ?? 2_000);
  let mode: 'REPLICATED' | 'DEGRADED' | undefined;
  for (;;) {
    const view = await visibleAtPeer(d, order, hold);
    if (view === 'VISIBLE') {
      mode = 'REPLICATED';
      break;
    }
    if (view === 'BLOCK_MOVED') {
      // Taken over before the peer saw our sale: the survivor may have resold the seat.
      // The buyer was never told; refund (G4) instead of confirming.
      await requestRefund(d, order, order.intentId!, 'TAKEN_OVER_BEFORE_REPLICATION');
      return;
    }
    if (Date.now() >= deadline) {
      if (await degradedAllowed(d, hold)) mode = 'DEGRADED';
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!mode) {
    throw new AppError(
      503,
      'CONFIRM_PENDING_REPLICATION',
      'Waiting for the other region to see the sale',
      undefined,
      true,
    );
  }
  await d.ddb
    .send(
      new UpdateCommand({
        TableName: d.table,
        Key: { pk: orderPk(order.orderId), sk: META },
        UpdateExpression: 'SET #state = :c, confirmed_mode = :m, replicated_at = :now',
        ConditionExpression: '#state = :ing',
        ExpressionAttributeNames: { '#state': 'state' },
        ExpressionAttributeValues: {
          ':c': 'CONFIRMED',
          ':ing': 'CONFIRMING',
          ':m': mode,
          ':now': d.now(),
        },
      }),
    )
    .catch((err: unknown) => {
      if (!isConditionalCheckFailed(err)) throw err; // already CONFIRMED by a concurrent retry
    });
}

type PeerView = 'VISIBLE' | 'NOT_YET' | 'BLOCK_MOVED';

/**
 * Does the peer replica show this sale, AND does the peer still see this region as the
 * owner of every block at the hold's epoch? If a takeover already happened (newer epoch),
 * the survivor may have resold the seat from a copy that lacked our write: never confirm.
 */
/**
 * Confirming without the peer (model-checked rule, test/escrow.model.test.ts): the peer is
 * dead to me (I hold its slot), I still hold MY slot, my fence is valid, and my own view
 * still has me owning every block at the hold's epoch. Holding the peer's slot alone is
 * not enough: the model found a double-failure sequence where that confirms a stale sale.
 */
async function degradedAllowed(d: PaymentDeps, hold: Hold): Promise<boolean> {
  const peer = d.peer!;
  if (!(await peer.heldByMe()) || !(await peer.ownSlotMine())) return false;
  const fence = await d.ddb.send(
    new GetCommand({
      TableName: d.table,
      Key: { pk: `FENCE#${d.region}`, sk: META },
      ConsistentRead: true,
    }),
  );
  if (
    !((fence.Item?.valid_until as number | undefined) ?? 0) ||
    (fence.Item!.valid_until as number) <= d.now()
  )
    return false;
  for (const s of hold.seats) {
    const o = await currentBlock(d, hold.eventId, s.block);
    if (o.owner !== d.region || o.superseded || o.epoch !== s.epoch) return false;
  }
  return true;
}

async function visibleAtPeer(d: PaymentDeps, order: Order, hold: Hold): Promise<PeerView> {
  const peer = d.peer!;
  const lag = d.simulatedReplicationLagMs?.() ?? 0;
  // Replication-delay drill: nothing written at CONFIRMING has "arrived" at the peer yet.
  if (lag > 0 && order.confirmedAt !== undefined && d.now() - order.confirmedAt < lag)
    return 'NOT_YET';
  try {
    for (const blk of [...new Set(hold.seats.map((s) => s.block))]) {
      const r = await peer.ddb.send(
        new QueryCommand({
          TableName: d.table,
          KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
          ExpressionAttributeValues: { ':pk': eventPk(hold.eventId), ':p': blockPrefix(blk) },
          ScanIndexForward: false,
          Limit: 1,
        }),
      );
      const it = r.Items?.[0];
      const epoch = hold.seats.find((s) => s.block === blk)!.epoch;
      if (it && (epochOf(it.sk as string) > epoch || it.owner_region !== d.region))
        return 'BLOCK_MOVED';
    }
    const o = await peer.ddb.send(
      new GetCommand({ TableName: d.table, Key: { pk: orderPk(order.orderId), sk: META } }),
    );
    if (!o.Item || !['CONFIRMING', 'CONFIRMED'].includes(o.Item.state as string)) return 'NOT_YET';
    for (const s of hold.seats) {
      const r = await peer.ddb.send(
        new GetCommand({
          TableName: d.table,
          Key: { pk: seatPk(hold.eventId, s.block), sk: seatSk(s.seat, s.epoch) },
        }),
      );
      if (r.Item?.status !== 'SOLD' || r.Item.order_id !== order.orderId) return 'NOT_YET';
    }
    return 'VISIBLE';
  } catch {
    return 'NOT_YET'; // peer unreachable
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
          ConditionExpression: '#state IN (:p, :e, :ing)',
          ExpressionAttributeNames: { '#state': 'state' },
          ExpressionAttributeValues: {
            ':rr': 'REFUND_REQUESTED',
            ':ing': 'CONFIRMING',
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
