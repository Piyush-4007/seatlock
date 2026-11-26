import type { SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { gatewayKeys } from '@seatlock/shared/secrets';
import { SIGNATURE_HEADER, signWebhook } from '@seatlock/shared/webhook';
import type { Delivery } from '../gateway.js';

const SECRET_ID = process.env.GATEWAY_SECRET_ID ?? 'seatlock/mockgw';

/**
 * Delivers queued webhooks. A non-2xx answer fails the record, so SQS redelivers it
 * (at-least-once, like a real gateway); after 5 attempts it lands in the DLQ.
 */
export async function handler(e: SQSEvent): Promise<SQSBatchResponse> {
  const { webhookSecret } = await gatewayKeys(SECRET_ID);
  const failures: { itemIdentifier: string }[] = [];
  await Promise.all(
    e.Records.map(async (rec) => {
      try {
        const d = JSON.parse(rec.body) as Delivery;
        const raw = JSON.stringify(d.event);
        const res = await fetch(d.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            [SIGNATURE_HEADER]: signWebhook(webhookSecret, raw, Math.floor(Date.now() / 1000)),
          },
          body: raw,
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) throw new Error(`merchant answered ${res.status}`);
      } catch (err) {
        console.warn(
          JSON.stringify({
            msg: 'delivery failed',
            messageId: rec.messageId,
            receive: rec.attributes.ApproximateReceiveCount,
            err: String(err),
          }),
        );
        failures.push({ itemIdentifier: rec.messageId });
      }
    }),
  );
  return { batchItemFailures: failures };
}
