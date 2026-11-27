import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { META, holdExpGsiPk, minuteBucket, sweepPk } from '@seatlock/shared/keys';
import { GSI1 } from '@seatlock/shared/table';
import { releaseHold, type BookingDeps } from './holds.js';

export interface SweepResult {
  released: number;
  /** now - expires_at for each released hold: the G5 measurement. */
  lagsMs: number[];
  bucketsScanned: number;
  errors: number;
}

/** Never scan more than a day of minute buckets in one run. */
const MAX_BUCKETS = 24 * 60;
/** First run (no watermark yet) looks back this far. */
const FIRST_RUN_LOOKBACK = 60;

/**
 * Releases every expired HELD hold in this region.
 *
 * Holds are indexed by expiry minute (sparse GSI1). A watermark item remembers
 * the last fully swept minute, so if the sweeper is down for a while the next
 * run catches up from where it stopped instead of a fixed look-back window.
 * TTL is only a storage clean-up; it never frees seats.
 */
export async function sweepExpired(d: BookingDeps, sweepRegion = d.region): Promise<SweepResult> {
  const now = d.now();
  // Sweeping a taken-over peer's holds keeps its own watermark (single writer per item).
  const wmKey =
    sweepRegion === d.region ? sweepPk(d.region) : sweepPk(`${sweepRegion}@${d.region}`);
  const current = minuteBucket(now);
  const wm = await d.ddb.send(
    new GetCommand({
      TableName: d.table,
      Key: { pk: wmKey, sk: META },
      ConsistentRead: true,
    }),
  );
  const sweptThrough =
    (wm.Item?.swept_through as number | undefined) ?? current - FIRST_RUN_LOOKBACK - 1;
  const from = Math.max(sweptThrough + 1, current - MAX_BUCKETS);

  const result: SweepResult = { released: 0, lagsMs: [], bucketsScanned: 0, errors: 0 };
  for (let b = from; b <= current; b++) {
    result.bucketsScanned++;
    let start: Record<string, unknown> | undefined;
    do {
      const r = await d.ddb.send(
        new QueryCommand({
          TableName: d.table,
          IndexName: GSI1,
          KeyConditionExpression: 'gsi1pk = :pk AND gsi1sk <= :now',
          ExpressionAttributeValues: { ':pk': holdExpGsiPk(sweepRegion, b), ':now': now },
          ExclusiveStartKey: start,
        }),
      );
      for (const it of r.Items ?? []) {
        const holdId = (it.pk as string).slice('HOLD#'.length);
        try {
          const h = await releaseHold(d, holdId, 'EXPIRED', { onlyIfExpired: true });
          if (h.changed) {
            result.released++;
            result.lagsMs.push((h.releasedAt ?? now) - h.expiresAt);
          }
        } catch (err) {
          result.errors++;
          console.error(JSON.stringify({ msg: 'sweep release failed', holdId, err: String(err) }));
        }
      }
      start = r.LastEvaluatedKey;
    } while (start);
  }

  // Only buckets strictly in the past are complete; the current minute is re-scanned next run.
  if (result.errors === 0) {
    await d.ddb.send(
      new PutCommand({
        TableName: d.table,
        Item: {
          pk: wmKey,
          sk: META,
          type: 'SWEEP',
          swept_through: current - 1,
          at: now,
        },
      }),
    );
  }
  return result;
}
