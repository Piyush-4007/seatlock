import { describe, expect, it } from 'vitest';
import { pendingRetryS, queueUrl } from '../src/handlers/webhook-worker.js';

describe('webhook worker: confirms waiting on replication back off in SQS', () => {
  it('2, 4, 8, 16, then 30 s; 20 receives cover ~8.5 min of stall', () => {
    expect([1, 2, 3, 4, 5, 6, 20].map(pendingRetryS)).toEqual([2, 4, 8, 16, 30, 30, 30]);
    const total = Array.from({ length: 20 }, (_, i) => pendingRetryS(i + 1)).reduce(
      (a, b) => a + b,
    );
    expect(total).toBe(510);
  });
  it('queue URL from the event source ARN', () => {
    expect(queueUrl('arn:aws:sqs:ap-south-2:228873781549:seatlock-hyd-webhooks')).toBe(
      'https://sqs.ap-south-2.amazonaws.com/228873781549/seatlock-hyd-webhooks',
    );
  });
});
