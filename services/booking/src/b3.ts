/**
 * Baseline B3: let DynamoDB do it. Seats live in ONE multi-Region strongly consistent (MRSC)
 * global table (Mumbai + Singapore replicas, Tokyo witness: MRSC isn't offered in
 * Hyderabad). Any region claims any seat with a conditional write, and MRSC makes that
 * write linearizable across regions, so no escrow, leases or fencing are needed.
 *
 * The price: every write waits for the other region (Mumbai <-> Singapore), and MRSC has no
 * transactions and no TTL, so the booking code can't run on it as-is. B3 therefore runs the
 * part where consistency matters, the seat claim (hold) and the sale (confirm), and leaves
 * out the waiting room and payment, which are the same in every design. See docs/results.md.
 */
import { randomUUID } from 'node:crypto';
import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';

export interface B3Deps {
  ddb: Doc;
  table: string;
  region: string;
  now: () => number;
  holdTtlMs: number;
}

const key = (eventId: string, block: string, seat: string) => ({
  pk: `B3#${eventId}#${block}`,
  sk: seat,
});

const ID = /^[A-Za-z0-9_-]{1,64}$/;
function check(...xs: unknown[]) {
  for (const x of xs)
    if (typeof x !== 'string' || !ID.test(x)) throw new AppError(400, 'BAD_REQUEST', 'bad id');
}

/** Claim a seat: free (never written, AVAILABLE) or held past its expiry. */
export async function b3Hold(
  d: B3Deps,
  r: { eventId: string; block: string; seat: string; buyerId: string },
) {
  check(r.eventId, r.block, r.seat, r.buyerId);
  const holdId = randomUUID();
  const now = d.now();
  try {
    await d.ddb.send(
      new UpdateCommand({
        TableName: d.table,
        Key: key(r.eventId, r.block, r.seat),
        UpdateExpression:
          'SET #s = :held, hold_id = :h, buyer_id = :b, expires_at = :exp, held_in = :rg',
        ConditionExpression:
          'attribute_not_exists(#s) OR #s = :avail OR (#s = :held AND expires_at < :now)',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':held': 'HELD',
          ':avail': 'AVAILABLE',
          ':h': holdId,
          ':b': r.buyerId,
          ':exp': now + d.holdTtlMs,
          ':now': now,
          ':rg': d.region,
        },
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err))
      throw new AppError(409, 'SEAT_UNAVAILABLE', 'Seat is held or sold');
    throw err;
  }
  return { holdId, status: 'HELD' as const, expiresAt: now + d.holdTtlMs };
}

/** Sell a held seat: only the hold that owns it, and only before it expires. */
export async function b3Confirm(
  d: B3Deps,
  r: { eventId: string; block: string; seat: string; holdId: string },
) {
  check(r.eventId, r.block, r.seat);
  if (typeof r.holdId !== 'string' || r.holdId.length > 64)
    throw new AppError(400, 'BAD_REQUEST', 'bad holdId');
  try {
    await d.ddb.send(
      new UpdateCommand({
        TableName: d.table,
        Key: key(r.eventId, r.block, r.seat),
        UpdateExpression: 'SET #s = :sold, sold_at = :now, sold_in = :rg',
        ConditionExpression: '#s = :held AND hold_id = :h AND expires_at >= :now',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':sold': 'SOLD',
          ':held': 'HELD',
          ':h': r.holdId,
          ':now': d.now(),
          ':rg': d.region,
        },
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err))
      throw new AppError(409, 'HOLD_NOT_AVAILABLE', 'Hold expired or seat taken');
    throw err;
  }
  return { state: 'CONFIRMED' as const };
}
