import { emitMetrics } from '@seatlock/shared/metrics';
import { reconcile } from '../payments/reconcile.js';
import { refreshChaos } from '../chaos.js';
import { paymentDepsFromEnv } from '../payments/runtime.js';

const deps = paymentDepsFromEnv();

/** Nightly by schedule; invoke manually with {"fromMs":..,"toMs":..} for a specific window. */
export async function handler(
  input: { fromMs?: number; toMs?: number; graceMs?: number; remediate?: boolean } = {},
) {
  await refreshChaos(deps.ddb, deps.table, deps.region);
  const to = input.toMs ?? Date.now();
  const from = input.fromMs ?? to - 2 * 86_400_000;
  const r = await reconcile(deps, from, to, {
    ...(input.graceMs !== undefined ? { graceMs: input.graceMs } : {}),
    remediate: input.remediate ?? true,
  });
  emitMetrics(
    { Region: deps.region },
    {
      ReconOrphans: { unit: 'Count', values: [r.orphans.length] },
      ReconDoubleCharges: { unit: 'Count', values: [r.doubleCharges.length] },
      ReconCaptured: { unit: 'Count', values: [r.captured] },
      ReconRemediated: { unit: 'Count', values: [r.remediated.length] },
    },
  );
  console.log(
    JSON.stringify({
      msg: 'reconcile done',
      ...r,
      orphans: r.orphans.slice(0, 20),
      doubleCharges: r.doubleCharges.slice(0, 20),
    }),
  );
  return r;
}
