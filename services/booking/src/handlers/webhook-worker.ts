import { ChangeMessageVisibilityCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { SQSBatchResponse, SQSEvent, SQSRecord } from 'aws-lambda';
import { AppError } from '@seatlock/shared/errors';
import type { WebhookEvent } from '@seatlock/shared/gateway-types';
import { emitMetrics } from '@seatlock/shared/metrics';
import { handleWebhook } from '../payments/orders.js';
import { refreshChaos } from '../chaos.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';

const deps = paymentDepsFromEnv();
const sqs = new SQSClient({ region: deps.region });

/**
 * Retry delay for a confirm still waiting on the other region (instead of the 60 s
 * visibility): 2, 4, 8, 16, then 30 s. The 20 receives before the DLQ then cover ~8.5 min
 * of replication stall (Sprint 5 FIS drill: up to 6 min) without holding a Lambda.
 */
export const pendingRetryS = (receiveCount: number) =>
  Math.min(30, 2 ** Math.max(1, Math.min(receiveCount, 5)));

/** arn:aws:sqs:<region>:<account>:<name> -> https://sqs.<region>.amazonaws.com/<account>/<name> */
export const queueUrl = (arn: string) => {
  const [, , , region, account, name] = arn.split(':');
  return `https://sqs.${region}.amazonaws.com/${account}/${name}`;
};

/**
 * Applies verified webhooks from the intake queue; failed records are retried by SQS, then DLQ.
 *
 * Records are processed in PARALLEL: under escrow each confirm waits ~1 s for the other
 * region to see the sale, and one-at-a-time processing capped confirms at ~10/s per region
 * (Sprint 4 storms: 36 s median from order to confirm). Records are independent orders,
 * and duplicates of one webhook are already safe concurrently (conditional writes).
 */
export async function handler(e: SQSEvent): Promise<SQSBatchResponse> {
  await refreshChaos(deps.ddb, deps.table, deps.region);
  const outcomes: Record<string, number> = {};
  const results = await Promise.all(
    e.Records.map(async (rec) => {
      try {
        const outcome = await handleWebhook(deps, JSON.parse(rec.body) as WebhookEvent);
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        return undefined;
      } catch (err) {
        await onFailure(rec, err);
        return { itemIdentifier: rec.messageId };
      }
    }),
  );
  const failures = results.filter((f): f is { itemIdentifier: string } => f !== undefined);
  emitMetrics(
    { Region: deps.region },
    {
      WebhooksProcessed: { unit: 'Count', values: [e.Records.length - failures.length] },
      WebhooksDuplicate: { unit: 'Count', values: [outcomes.DUPLICATE ?? 0] },
      WebhooksUnmatched: { unit: 'Count', values: [outcomes.UNMATCHED ?? 0] },
      WebhooksPendingReplication: {
        unit: 'Count',
        values: [outcomes.PENDING_REPLICATION ?? 0],
      },
    },
  );
  return { batchItemFailures: failures };

  async function onFailure(rec: SQSRecord, err: unknown) {
    const pending = err instanceof AppError && err.code === 'CONFIRM_PENDING_REPLICATION';
    if (pending) {
      outcomes.PENDING_REPLICATION = (outcomes.PENDING_REPLICATION ?? 0) + 1;
      // Not an error: the other region hasn't seen the sale yet. Retry soon.
      await sqs
        .send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: queueUrl(rec.eventSourceARN),
            ReceiptHandle: rec.receiptHandle,
            VisibilityTimeout: pendingRetryS(Number(rec.attributes?.ApproximateReceiveCount ?? 1)),
          }),
        )
        .catch((e2: unknown) =>
          console.error(JSON.stringify({ msg: 'visibility change failed', err: String(e2) })),
        );
      return;
    }
    console.error(
      JSON.stringify({
        msg: 'webhook processing failed',
        messageId: rec.messageId,
        err: String(err),
      }),
    );
  }
}
