/**
 * Delivery-chaos property test for the booking saga (G3, G4).
 *
 * Each run: a few orders, each with a random buyer behaviour; random gateway faults
 * (duplicates with same/new ids, drops); webhooks delivered in a random order with
 * a sweep (hold expiry) at a random point in the middle; then late deliveries,
 * refund workflows, and the reconciler. Invariants at the end:
 *
 *   P1  every intent ends CAPTURED+CONFIRMED+SOLD, or REFUNDED, or never charged (EXPIRED)
 *   P2  a SOLD seat always belongs to a CONFIRMED order whose intent is CAPTURED
 *   P3  no order keeps more than one capture (G3)
 *   P4  reconciler: 0 orphans, 0 double charges (G4)
 */
import fc from 'fast-check';
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Doc } from '@seatlock/shared/ddb';
import { localTableInput } from '@seatlock/shared/table';
import * as gw from '@seatlock/mock-gateway/gateway';
import { createEvent } from '../src/events.js';
import { createSeatHold, releaseHold } from '../src/holds.js';
import { createOrder, getOrder, handleWebhook, type Order } from '../src/payments/orders.js';
import { reconcile } from '../src/payments/reconcile.js';
import { sweepExpired } from '../src/sweeper.js';
import { paymentWorld } from './payments-support.js';
import { DDB_ENDPOINT, makeTestTable, readSeats } from './support.js';

const RUNS = Number(process.env.PAYMENT_PROPERTY_RUNS ?? process.env.PROPERTY_RUNS ?? 100);
const suite = DDB_ENDPOINT ? describe : describe.skip;

/** Small deterministic PRNG so a failing run's gateway faults replay exactly. */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * releasedUnsettled: the hold is released WITHOUT settling with the gateway (what a region
 * failover or a bug would do), a rival takes the seat, then the buyer pays. Money arrives
 * for a seat that is gone: the only correct outcome is a refund.
 */
type Behaviour =
  'never' | 'pay' | 'declineThenPay' | 'doubleClick' | 'payTooLate' | 'releasedUnsettled';

suite(`payment delivery-chaos property test (${RUNS} runs)`, () => {
  let ddb: Doc;
  let table: string;
  let gwTable: string;
  let drop: () => Promise<void>;
  let run = 0;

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

  const scenario = fc.record({
    behaviours: fc.array(
      fc.constantFrom<Behaviour>(
        'never',
        'pay',
        'declineThenPay',
        'doubleClick',
        'payTooLate',
        'releasedUnsettled',
      ),
      { minLength: 1, maxLength: 4 },
    ),
    duplicateCopies: fc.integer({ min: 0, max: 2 }),
    duplicateNewIds: fc.boolean(),
    dropRate: fc.constantFrom(0, 0.3, 1),
    seed: fc.integer(),
    /** Fraction of webhooks delivered before the hold-expiry sweep. */
    deliverBeforeSweep: fc.double({ min: 0, max: 1, noNaN: true }),
  });

  it(
    'every payment ends in a ticket or a refund; never two captures; reconciler clean',
    async () => {
      await fc.assert(
        fc.asyncProperty(scenario, async (sc) => {
          run++;
          const start = Date.UTC(2027, 0, 1) + run * 86_400_000 * 2; // isolated day(s) per run
          const region = `ap-south-1-p${run}`;
          const w = paymentWorld(ddb, table, gwTable, {
            region,
            startMs: start,
            random: mulberry32(sc.seed),
          });
          await w.setFaults({
            duplicateCopies: sc.duplicateCopies,
            duplicateNewIds: sc.duplicateNewIds,
            dropRate: sc.dropRate,
          });
          await sweepExpired(w.deps); // watermark for this run's region

          const eventId = `pp${run}${Date.now().toString(36)}`;
          await createEvent(ddb, table, {
            eventId,
            name: eventId,
            mode: 'SEATED',
            capacity: 5,
            blockSize: 5,
            ownerFor: () => region,
          });
          const orders: { b: Behaviour; seat: string; order: Order }[] = [];
          for (const [i, b] of sc.behaviours.entries()) {
            const seat = `S00${i + 1}`;
            const hold = await createSeatHold(w.deps, {
              holdId: `r${run}h${i}`,
              eventId,
              buyerId: `b${i}`,
              seats: [{ block: 'B001', seat }],
            });
            const order = await createOrder(w.deps, hold.holdId, `b${i}`);
            orders.push({ b, seat, order });
          }

          const payOnce = async (o: Order) =>
            gw.pay(w.gateway, o.intentId!, o.clientSecret!).catch(() => undefined);
          for (const { b, order } of orders) {
            if (b === 'pay') await payOnce(order);
            if (b === 'releasedUnsettled') {
              const settle = w.deps.beforeRelease;
              w.deps.beforeRelease = undefined;
              await releaseHold(w.deps, order.holdId, 'CANCELLED');
              w.deps.beforeRelease = settle;
              const seat = orders.find((o) => o.order.orderId === order.orderId)!.seat;
              await createSeatHold(w.deps, {
                holdId: `r${run}rival${seat}`,
                eventId,
                buyerId: 'rival',
                seats: [{ block: 'B001', seat }],
              });
              await payOnce(order);
            }
            if (b === 'doubleClick') await Promise.all([payOnce(order), payOnce(order)]);
            if (b === 'declineThenPay') {
              const saved = w.gateway.random;
              w.gateway.random = () => 0; // < failPaymentRate below, and < dropRate only if dropRate > 0
              await gw.setFaults(w.gateway, {
                ...(await gw.getFaults(w.gateway)),
                failPaymentRate: 1,
              });
              await payOnce(order);
              await gw.setFaults(w.gateway, {
                ...(await gw.getFaults(w.gateway)),
                failPaymentRate: 0,
              });
              w.gateway.random = saved;
              await payOnce(order);
            }
          }

          // Shuffle deliveries; some arrive before the expiry sweep, the rest after.
          const rnd = mulberry32(sc.seed ^ 0x9e3779b9);
          const queue = w.outbox.splice(0).sort(() => rnd() - 0.5);
          const cut = Math.floor(queue.length * sc.deliverBeforeSweep);
          for (const d of queue.slice(0, cut)) await handleWebhook(w.deps, d.event);

          w.clock.now += 6 * 60_000; // all holds expired
          const sweep = await sweepExpired(w.deps);
          expect(sweep.errors).toBe(0);
          for (const { b, order } of orders) if (b === 'payTooLate') await payOnce(order); // must be refused (cancelled)

          for (const d of [...queue.slice(cut), ...w.outbox.splice(0)])
            await handleWebhook(w.deps, d.event);
          await w.runRefundWorkflows();
          for (const d of w.outbox.splice(0)) await handleWebhook(w.deps, d.event); // refund.processed etc.

          // Nightly reconciler (self-healing), then whatever it started.
          w.clock.now += 60 * 60_000;
          await reconcile(w.deps, start - 60_000, w.clock.now + 1, { graceMs: 0 });
          await w.runRefundWorkflows();
          for (const d of w.outbox.splice(0)) await handleWebhook(w.deps, d.event);

          // ---- invariants ------------------------------------------------------
          const seats = await readSeats(ddb, table, eventId, ['B001']);
          for (const { seat, order } of orders) {
            const o = (await getOrder(w.deps, order.orderId))!;
            const intent = await gw.getIntent(w.gateway, order.intentId!);
            const s = seats.find((x) => x.seat === seat)!;
            if (intent.status === 'CAPTURED') {
              expect(o.state, `P1 ${order.orderId}`).toBe('CONFIRMED');
              expect(s.status, `P1 seat ${seat}`).toBe('SOLD');
            } else if (intent.status === 'REFUNDED') {
              expect(o.state, `P1 ${order.orderId}`).toBe('REFUNDED');
              expect(s.holdId === order.holdId && s.status === 'SOLD').toBe(false);
            } else {
              expect(['EXPIRED'], `P1 ${order.orderId} intent ${intent.status}`).toContain(o.state);
              expect(s.holdId === order.holdId && s.status === 'SOLD').toBe(false);
            }
          }
          for (const s of seats.filter((x) => x.status === 'SOLD')) {
            const o = (await getOrder(w.deps, `O${s.holdId}`))!;
            expect(o.state, 'P2').toBe('CONFIRMED');
            expect((await gw.getIntent(w.gateway, o.intentId!)).status, 'P2').toBe('CAPTURED');
          }
          const r = await reconcile(w.deps, start - 60_000, w.clock.now + 1, {
            graceMs: 0,
            remediate: false,
          });
          const mine = new Set(orders.map((o) => o.order.orderId));
          expect(
            r.orphans.filter((x) => mine.has(x.orderId)),
            'P4 orphans',
          ).toEqual([]);
          expect(
            r.doubleCharges.filter((x) => mine.has(x.orderId)),
            'P3 double charges',
          ).toEqual([]);
        }),
        { numRuns: RUNS },
      );
    },
    60_000 + RUNS * 2_000,
  );
});
