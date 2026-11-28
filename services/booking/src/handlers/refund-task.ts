import type { RefundRequest } from '../payments/orders.js';
import { checkGatewayRefund, requestGatewayRefund } from '../payments/refunds.js';
import { refreshChaos } from '../chaos.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';

const deps = paymentDepsFromEnv();

type Input = RefundRequest & { action: 'request' | 'check'; refundId?: string };

/** Task Lambda for the refund state machine (Step Functions Standard). */
export async function handler(input: Input) {
  await refreshChaos(deps.ddb, deps.table, deps.region);
  if (input.action === 'request') return requestGatewayRefund(deps, input);
  if (!input.refundId) throw new Error('refundId required for check');
  return checkGatewayRefund(deps, { ...input, refundId: input.refundId });
}
