import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { localTableInput } from '@seatlock/shared/table';
import * as gw from '@seatlock/mock-gateway/gateway';
import { createEvent } from '../src/events.js';
import { createSeatHold, getHold, releaseHold } from '../src/holds.js';
import { createOrder, getOrder, handleWebhook } from '../src/payments/orders.js';
import { reconcile } from '../src/payments/reconcile.js';
import { verifyTicket } from '../src/payments/tickets.js';
import { sweepExpired } from '../src/sweeper.js';
import { paymentWorld, type PaymentWorld } from './payments-support.js';
import { DDB_ENDPOINT, REGION, makeTestTable, readSeats } from './support.js';

const suite = DDB_ENDPOINT ? describe : describe.skip;

suite('payments + booking saga on DynamoDB Local', () => {
  let ddb: Doc;
  let table: string;
  let gwTable: string;
  let drop: () => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    ({ ddb, table, drop } = await makeTestTable());
    gwTable = `${table}_gw`;
    await new DynamoDBClient({
      endpoint: DDB_ENDPOINT,
      region: 'local',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    }).send(new CreateTableCommand(localTableInput(gwTable)));
  });
  afterAll(async () => drop());

  /** Fresh world + event + one held seat with an order. */
  async function booked(seat = 'S001', startMs?: number) {
    const w = paymentWorld(ddb, table, gwTable, startMs ? { startMs } : {});
    await w.setFaults({});
    const eventId = `pe${++n}${Date.now().toString(36)}`;
    await createEvent(ddb, table, {
      eventId,
      name: eventId,
      mode: 'SEATED',
      capacity: 10,
      blockSize: 10,
      ownerFor: () => REGION,
      pricePaise: 250_000,
    });
    const hold = await createSeatHold(w.deps, {
      holdId: `h${n}x${eventId}`,
      eventId,
      buyerId: 'buyer1',
      seats: [{ block: 'B001', seat }],
    });
    const order = await createOrder(w.deps, hold.holdId, 'buyer1');
    return { w, eventId, hold, order };
  }
  const deliverAll = async (w: PaymentWorld) => {
    const out = w.outbox.splice(0);
    for (const d of out) await handleWebhook(w.deps, d.event);
  };
  const seatStatus = async (eventId: string, seat = 'S001') =>
    (await readSeats(ddb, table, eventId, ['B001'])).find((r) => r.seat === seat)!.status;

  it('happy path: pay -> webhook -> CONFIRMED, seat SOLD, valid signed ticket', async () => {
    const { w, eventId, order } = await booked();
    expect(order.state).toBe('PENDING_PAYMENT');
    expect(order.amount).toBe(250_000);
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    await deliverAll(w);
    const o = (await getOrder(w.deps, order.orderId))!;
    expect(o.state).toBe('CONFIRMED');
    expect(await seatStatus(eventId)).toBe('SOLD');
    const claims = verifyTicket('test-ticket-key', o.ticket!);
    expect(claims?.seats).toEqual([{ block: 'B001', seat: 'S001' }]);
    expect(verifyTicket('other-key', o.ticket!)).toBeUndefined();
  });

  it('createOrder is idempotent: same order, same intent', async () => {
    const { w, order, hold } = await booked();
    const again = await createOrder(w.deps, hold.holdId, 'buyer1');
    expect(again.orderId).toBe(order.orderId);
    expect(again.intentId).toBe(order.intentId);
  });

  it('duplicate webhooks (same id and new ids) have exactly one effect', async () => {
    const { w, eventId, order } = await booked();
    await w.setFaults({ duplicateCopies: 3, duplicateNewIds: true });
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    expect(w.outbox).toHaveLength(4);
    const outcomes: string[] = [];
    for (const d of w.outbox.splice(0)) outcomes.push(await handleWebhook(w.deps, d.event));
    expect(outcomes.filter((x) => x === 'CONFIRMED')).toHaveLength(1);
    expect(w.refundsStarted).toHaveLength(0);
    expect(await seatStatus(eventId)).toBe('SOLD');
  });

  it('out of order: a late payment.failed after the capture changes nothing', async () => {
    const { w, order } = await booked();
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    await deliverAll(w);
    await handleWebhook(w.deps, {
      id: 'evt_late_fail',
      type: 'payment.failed',
      created: w.clock.now,
      data: {
        intentId: order.intentId!,
        orderId: order.orderId,
        amount: order.amount,
        currency: 'INR',
      },
    });
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('CONFIRMED');
  });

  it('webhook never arrives: the sweeper finds the capture at expiry and confirms', async () => {
    const { w, eventId, order, hold } = await booked('S002', Date.UTC(2026, 10, 28, 1));
    await sweepExpired(w.deps); // watermark
    await w.setFaults({ dropRate: 1 });
    w.gateway.random = () => 0;
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    expect(w.outbox).toHaveLength(0);
    w.clock.now += 6 * 60_000;
    await sweepExpired(w.deps);
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('CONFIRMED');
    expect((await getHold(w.deps, hold.holdId))!.status).toBe('SOLD');
    expect(await seatStatus(eventId, 'S002')).toBe('SOLD');
  });

  it('abandoned checkout: sweeper cancels the intent, order EXPIRED, seat free, late pay refused', async () => {
    const { w, eventId, order, hold } = await booked('S003', Date.UTC(2026, 10, 28, 2));
    await sweepExpired(w.deps);
    w.clock.now += 6 * 60_000;
    await sweepExpired(w.deps);
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('EXPIRED');
    expect((await getHold(w.deps, hold.holdId))!.status).toBe('RELEASED');
    expect(await seatStatus(eventId, 'S003')).toBe('AVAILABLE');
    const err = (await gw
      .pay(w.gateway, order.intentId!, order.clientSecret!)
      .catch((e: unknown) => e)) as AppError;
    expect(err.code).toBe('INTENT_CANCELLED');
  });

  it('capture arrives after the hold was released: refunded, seat stays with whoever has it (G4)', async () => {
    const { w, eventId, order, hold } = await booked('S004');
    // Simulate a capture the gateway reports for an order whose hold is already gone.
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    const captured = w.outbox.splice(0);
    w.deps.beforeRelease = undefined; // force-release without settling, to construct the race
    await releaseHold(w.deps, hold.holdId, 'CANCELLED', { buyerId: 'buyer1' });
    const rival = await createSeatHold(w.deps, {
      holdId: `rival${n}`,
      eventId,
      buyerId: 'rival',
      seats: [{ block: 'B001', seat: 'S004' }],
    });
    for (const d of captured) await handleWebhook(w.deps, d.event);
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('REFUND_REQUESTED');
    expect(w.refundsStarted).toHaveLength(1);
    await w.runRefundWorkflows();
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('REFUNDED');
    expect((await gw.getIntent(w.gateway, order.intentId!)).status).toBe('REFUNDED');
    expect((await getHold(w.deps, rival.holdId))!.status).toBe('HELD'); // rival untouched
  });

  it('buyer cancels an unpaid hold: intent cancelled first, then seats freed', async () => {
    const { w, eventId, order, hold } = await booked('S005');
    await releaseHold(w.deps, hold.holdId, 'CANCELLED', { buyerId: 'buyer1' });
    expect((await gw.getIntent(w.gateway, order.intentId!)).status).toBe('CANCELLED');
    expect((await getOrder(w.deps, order.orderId))!.state).toBe('EXPIRED');
    expect(await seatStatus(eventId, 'S005')).toBe('AVAILABLE');
  });

  it('reconciler: clean books -> 0 orphans; a captured-but-ignored payment -> 1 orphan', async () => {
    const start = Date.UTC(2026, 10, 29, 3);
    const { w, order } = await booked('S006', start);
    await gw.pay(w.gateway, order.intentId!, order.clientSecret!);
    await deliverAll(w);
    // A second order whose capture webhook is lost and never swept (sabotage).
    const lost = await booked('S007', start);
    await gw.pay(lost.w.gateway, lost.order.intentId!, lost.order.clientSecret!);
    lost.w.outbox.length = 0;

    w.clock.now = start + 60 * 60_000;
    // Report-only first: the lost capture is an orphan.
    const r = await reconcile(w.deps, start - 60_000, w.clock.now, { remediate: false });
    const mine = r.orphans.filter((o) => o.orderId === lost.order.orderId);
    expect(mine).toHaveLength(1);
    expect(r.orphans.some((o) => o.orderId === order.orderId)).toBe(false);
    expect(r.doubleCharges).toHaveLength(0);

    // Self-healing run: the hold is still HELD (never swept here), so the booking is confirmed.
    const healed = await reconcile(w.deps, start - 60_000, w.clock.now);
    expect(healed.remediated.find((x) => x.orderId === lost.order.orderId)?.outcome).toBe(
      'CONFIRMED',
    );
    const after = await reconcile(w.deps, start - 60_000, w.clock.now, { remediate: false });
    expect(after.orphans.filter((o) => o.orderId === lost.order.orderId)).toHaveLength(0);
  });
});
