import type { Doc } from '@seatlock/shared/ddb';
import { NO_FAULTS, type Faults } from '@seatlock/shared/gateway-types';
import * as gw from '@seatlock/mock-gateway/gateway';
import type { PaymentGateway } from '../src/payments/gateway-client.js';
import {
  settleBeforeRelease,
  type PaymentDeps,
  type RefundRequest,
} from '../src/payments/orders.js';
import { checkGatewayRefund, requestGatewayRefund } from '../src/payments/refunds.js';
import { REGION } from './support.js';

/** The real mock-gateway logic behind the booking PaymentGateway interface (no HTTP hop). */
export function directGateway(g: gw.GatewayDeps): PaymentGateway {
  return {
    createIntent: (input, key) => gw.createIntent(g, input, key),
    getIntent: (id) => gw.getIntent(g, id),
    cancelIntent: (id) => gw.cancelIntent(g, id),
    refund: (id, key) => gw.createRefund(g, id, key),
    getRefund: (id) => gw.getRefund(g, id),
    listPayments: (from, to) => gw.listPayments(g, from, to),
  };
}

export interface PaymentWorld {
  deps: PaymentDeps;
  gateway: gw.GatewayDeps;
  /** Webhooks the gateway "sent" and nobody has delivered yet. */
  outbox: gw.Delivery[];
  /** Refund workflows that were started (each name at most once, like Step Functions). */
  refundsStarted: RefundRequest[];
  clock: { now: number };
  setFaults(f: Partial<Faults>): Promise<void>;
  /** Runs every started-but-not-run refund workflow to completion. */
  runRefundWorkflows(): Promise<void>;
}

export function paymentWorld(
  ddb: Doc,
  bookingTable: string,
  gatewayTable: string,
  opts: { region?: string; startMs?: number; random?: () => number } = {},
): PaymentWorld {
  const clock = { now: opts.startMs ?? Date.UTC(2026, 10, 27, 10, 0, 0) };
  const outbox: gw.Delivery[] = [];
  const refundsStarted: RefundRequest[] = [];
  const started = new Set<string>();
  const ran = new Set<string>();
  const gateway: gw.GatewayDeps = {
    ddb,
    table: gatewayTable,
    now: () => clock.now,
    ...(opts.random ? { random: opts.random } : {}),
    enqueue: async (ds) => {
      outbox.push(...ds);
    },
  };
  const deps: PaymentDeps = {
    ddb,
    table: bookingTable,
    region: opts.region ?? REGION,
    now: () => clock.now,
    holdTtlMs: 5 * 60_000,
    gateway: directGateway(gateway),
    ticketKey: async () => 'test-ticket-key',
    webhookUrl: 'https://booking.test/webhooks/payment',
    startRefund: async (r) => {
      const name = `${r.orderId}:${r.intentId}`;
      if (started.has(name)) return;
      started.add(name);
      refundsStarted.push(r);
    },
  };
  deps.beforeRelease = (hold) => settleBeforeRelease(deps, hold);
  return {
    deps,
    gateway,
    outbox,
    refundsStarted,
    clock,
    setFaults: async (f) => {
      await gw.setFaults(gateway, { ...NO_FAULTS, ...f });
    },
    runRefundWorkflows: async () => {
      for (const r of refundsStarted) {
        const name = `${r.orderId}:${r.intentId}`;
        if (ran.has(name)) continue;
        const { refundId } = await requestGatewayRefund(deps, r);
        const { done } = await checkGatewayRefund(deps, { ...r, refundId });
        if (done) ran.add(name);
      }
    },
  };
}
