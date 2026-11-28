import { emitMetrics } from '@seatlock/shared/metrics';
import { refreshChaos } from '../chaos.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';
import { sweepExpired } from '../sweeper.js';

/** Payment-aware deps: before an expired hold is released, its order is settled with the gateway. */
const deps = paymentDepsFromEnv();

/** Invoked every minute by EventBridge Scheduler. */
export async function handler(): Promise<{ released: number; errors: number }> {
  await refreshChaos(deps.ddb, deps.table, deps.region);
  const r = await sweepExpired(deps);
  // After a takeover the survivor also sweeps the lost region's expired holds.
  if (deps.peer && (await deps.peer.heldByMe().catch(() => false))) {
    const p = await sweepExpired(deps, deps.peer.region);
    r.released += p.released;
    r.lagsMs.push(...p.lagsMs);
    r.errors += p.errors;
  }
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
