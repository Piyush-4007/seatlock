import { makeDocClient } from '@seatlock/shared/ddb';
import { emitMetrics } from '@seatlock/shared/metrics';
import type { BookingDeps } from '../holds.js';
import { sweepExpired } from '../sweeper.js';

const deps: BookingDeps = {
  ddb: makeDocClient({ region: process.env.AWS_REGION }),
  table: process.env.TABLE_NAME ?? 'seatlock',
  region: process.env.AWS_REGION ?? 'ap-south-1',
  now: () => Date.now(),
  holdTtlMs: Number(process.env.HOLD_TTL_SECONDS ?? '300') * 1000,
};

/** Invoked every minute by EventBridge Scheduler. */
export async function handler(): Promise<{ released: number; errors: number }> {
  const r = await sweepExpired(deps);
  emitMetrics(
    { Region: deps.region },
    {
      HoldsReleased: { unit: 'Count', values: [r.released] },
      HoldReleaseLagMs: { unit: 'Milliseconds', values: r.lagsMs },
      SweepErrors: { unit: 'Count', values: [r.errors] },
    },
  );
  console.log(
    JSON.stringify({
      msg: 'sweep done',
      ...r,
      lagsMs: undefined,
      maxLagMs: Math.max(0, ...r.lagsMs),
    }),
  );
  if (r.errors > 0) throw new Error(`sweep had ${r.errors} errors; watermark not advanced`);
  return { released: r.released, errors: r.errors };
}
