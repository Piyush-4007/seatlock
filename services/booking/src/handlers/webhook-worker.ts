import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import type { WebhookEvent } from '@seatlock/shared/gateway-types';
import { emitMetrics } from '@seatlock/shared/metrics';
import { handleWebhook } from '../payments/orders.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';

const deps = paymentDepsFromEnv();

/** Applies verified webhooks from the intake queue; failed records are retried by SQS, then DLQ. */
export async function handler(e: SQSEvent): Promise<SQSBatchResponse> {
  const failures: { itemIdentifier: string }[] = [];
  const outcomes: Record<string, number> = {};
  for (const rec of e.Records) {
    try {
      const outcome = await handleWebhook(deps, JSON.parse(rec.body) as WebhookEvent);
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    } catch (err) {
      console.error(
        JSON.stringify({
          msg: 'webhook processing failed',
          messageId: rec.messageId,
          err: String(err),
        }),
      );
      failures.push({ itemIdentifier: rec.messageId });
    }
  }
  emitMetrics(
    { Region: deps.region },
    {
      WebhooksProcessed: { unit: 'Count', values: [e.Records.length - failures.length] },
      WebhooksDuplicate: { unit: 'Count', values: [outcomes.DUPLICATE ?? 0] },
      WebhooksUnmatched: { unit: 'Count', values: [outcomes.UNMATCHED ?? 0] },
    },
  );
  return { batchItemFailures: failures };
}
