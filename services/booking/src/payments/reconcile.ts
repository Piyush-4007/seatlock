import { PutCommand } from '@aws-sdk/lib-dynamodb';
import type { Intent } from '@seatlock/shared/gateway-types';
import { getOrder, onCaptured, type PaymentDeps } from './orders.js';

export interface ReconReport {
  from: number;
  to: number;
  intents: number;
  /** Money moved (captured, possibly refunded since). */
  captured: number;
  confirmedWithTicket: number;
  refunded: number;
  /** Captured, refund requested, still inside the grace period. */
  inFlight: number;
  /** G4 violations: captured, older than the grace period, neither ticketed nor refunded. */
  orphans: { intentId: string; orderId: string; orderState?: string; capturedAt?: number }[];
  /** G3 violations: more than one capture kept for one order. */
  doubleCharges: { orderId: string; intentIds: string[] }[];
  /** Stale captures this run re-drove through the capture logic (confirm or refund). */
  remediated: { intentId: string; orderId: string; outcome: string }[];
}

export interface ReconcileOptions {
  graceMs?: number;
  /**
   * Self-heal: re-run the capture logic for stale unmatched captures (confirms the
   * booking if its hold is still held, otherwise starts a refund). Default true.
   */
  remediate?: boolean;
}

/**
 * Nightly (and on-demand) money check: every captured payment must end in a ticket
 * or a refund (G4), and no order may keep more than one capture (G3).
 */
export async function reconcile(
  d: PaymentDeps,
  fromMs: number,
  toMs: number,
  opts: ReconcileOptions = {},
): Promise<ReconReport> {
  const graceMs = opts.graceMs ?? 15 * 60_000;
  const remediate = opts.remediate ?? true;
  const intents: Intent[] = await d.gateway.listPayments(fromMs, toMs);
  const now = d.now();
  const report: ReconReport = {
    from: fromMs,
    to: toMs,
    intents: intents.length,
    captured: 0,
    confirmedWithTicket: 0,
    refunded: 0,
    inFlight: 0,
    orphans: [],
    doubleCharges: [],
    remediated: [],
  };
  const keptByOrder = new Map<string, string[]>();

  for (const i of intents) {
    if (i.status !== 'CAPTURED' && i.status !== 'REFUNDED') continue;
    report.captured++;
    if (i.status === 'REFUNDED') {
      report.refunded++;
      continue;
    }
    keptByOrder.set(i.orderId, [...(keptByOrder.get(i.orderId) ?? []), i.id]);
    const order = await getOrder(d, i.orderId);
    if (order?.state === 'CONFIRMED' && order.intentId === i.id && order.ticket) {
      report.confirmedWithTicket++;
    } else if (now - (i.capturedAt ?? i.createdAt) < graceMs) {
      report.inFlight++;
    } else if (remediate && order && order.state !== 'REFUND_REQUESTED') {
      // A capture nobody acted on (e.g. hold released unsettled + webhook lost).
      const outcome = await onCaptured(d, i.orderId, { id: i.id, amount: i.amount });
      report.remediated.push({ intentId: i.id, orderId: i.orderId, outcome });
    } else {
      report.orphans.push({
        intentId: i.id,
        orderId: i.orderId,
        ...(order ? { orderState: order.state } : {}),
        ...(i.capturedAt ? { capturedAt: i.capturedAt } : {}),
      });
    }
  }
  for (const [orderId, ids] of keptByOrder) {
    if (ids.length > 1) report.doubleCharges.push({ orderId, intentIds: ids });
  }

  await d.ddb.send(
    new PutCommand({
      TableName: d.table,
      Item: {
        pk: `RECON#${d.region}`,
        sk: `RUN#${now}`,
        type: 'RECON',
        report,
        ttl: Math.floor(now / 1000) + 90 * 86400,
      },
    }),
  );
  return report;
}
