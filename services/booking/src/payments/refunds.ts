import { AppError } from '@seatlock/shared/errors';
import { markRefunded, type PaymentDeps, type RefundRequest } from './orders.js';

/** Step 1 of the refund workflow: ask the gateway (idempotent on order+intent). */
export async function requestGatewayRefund(
  d: PaymentDeps,
  r: RefundRequest,
): Promise<{ refundId: string }> {
  try {
    const refund = await d.gateway.refund(r.intentId, `refund-${r.orderId}-${r.intentId}`);
    return { refundId: refund.id };
  } catch (err) {
    if (err instanceof AppError && err.code === 'ALREADY_REFUNDED') {
      return { refundId: (err.details as { refundId: string }).refundId };
    }
    throw err; // Step Functions retries with backoff
  }
}

/** Step 2: confirm with the gateway, then record it on the order (covers a lost refund webhook). */
export async function checkGatewayRefund(
  d: PaymentDeps,
  r: RefundRequest & { refundId: string },
): Promise<{ done: boolean }> {
  const refund = await d.gateway.getRefund(r.refundId);
  if (refund.status !== 'PROCESSED') return { done: false };
  await markRefunded(d, r.orderId, r.intentId, r.refundId);
  return { done: true };
}
