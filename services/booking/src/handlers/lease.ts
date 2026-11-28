import { makeDocClient } from '@seatlock/shared/ddb';
import { CHAOS_ENABLED, chaos, leaseNow, refreshChaos } from '../chaos.js';
import { emitMetrics } from '@seatlock/shared/metrics';
import {
  RENEW_EVERY_MS,
  isArmed,
  probeOk,
  renewOwnLease,
  selfProbeGate,
  watchPeer,
  type LeaseDeps,
} from '../escrow/lease.js';

const deps: LeaseDeps = {
  ddb: makeDocClient({ region: process.env.AWS_REGION }),
  table: process.env.TABLE_NAME ?? 'seatlock',
  witness: makeDocClient({ region: process.env.WITNESS_REGION ?? 'ap-southeast-1' }),
  witnessTable: process.env.WITNESS_TABLE ?? 'seatlock-witness',
  region: process.env.AWS_REGION ?? 'ap-south-1',
  peerRegion: process.env.PEER_REGION ?? 'ap-south-2',
  now: CHAOS_ENABLED ? leaseNow : () => Date.now(),
};

const SELF_HEALTH_URL = process.env.SELF_HEALTH_URL;

/** One end-to-end probe of my own region's public API (ADR-0014). */
async function probeSelf(): Promise<boolean> {
  if (!SELF_HEALTH_URL) return true;
  try {
    const r = await fetch(SELF_HEALTH_URL, { signal: AbortSignal.timeout(2_000) });
    const body: unknown = await r.json().catch(() => null);
    return probeOk(r.status, body, deps.region);
  } catch {
    return false;
  }
}

/**
 * Invoked every minute. While any sale is armed it loops for ~55 s: renew my lease
 * every 4 s and watch the peer's. Unarmed: returns immediately (idle cost ~ 0).
 */
export async function handler(): Promise<{ armed: boolean; renewals: number; takeovers: number }> {
  const start = Date.now();
  if (!(await isArmed(deps.ddb, deps.table, start)))
    return { armed: false, renewals: 0, takeovers: 0 };
  let renewals = 0;
  let failures = 0;
  let takeovers = 0;
  let probeFailures = 0;
  let unservedTicks = 0;
  while (Date.now() - start < 55_000) {
    await refreshChaos(deps.ddb, deps.table, deps.region);
    if (chaos().witnessBlocked) {
      // Drill: this loop is cut off from the witness (API still serving). Renewals and
      // peer watching fail as they would on a real partition; the fence lapses on its own.
      failures++;
      console.error(JSON.stringify({ msg: 'renew failed', err: 'CHAOS: witness blocked' }));
      await new Promise((res) => setTimeout(res, 500));
      continue;
    }
    // Can this region actually sell? If not, don't renew (and don't take over the peer):
    // let the fence lapse so the healthy region takes my slot (ADR-0014).
    const gate = selfProbeGate(probeFailures, await probeSelf());
    probeFailures = gate.failures;
    if (!gate.serve) {
      unservedTicks++;
      console.error(JSON.stringify({ msg: 'self-probe failing, not renewing', probeFailures }));
      await new Promise((res) => setTimeout(res, RENEW_EVERY_MS));
      continue;
    }
    // One failed call must never end the loop: a dead loop stops renewals for up to a
    // minute and the peer takes over (Sprint 4 storms). Retry soon instead.
    let ok = false;
    try {
      ok = (await renewOwnLease(deps)).ok;
    } catch (err) {
      console.error(JSON.stringify({ msg: 'renew failed', err: String(err) }));
    }
    if (ok) renewals++;
    else failures++;
    try {
      const w = await watchPeer(deps);
      if (w.action === 'TOOK_OVER') takeovers++;
    } catch (err) {
      console.error(JSON.stringify({ msg: 'watch failed', err: String(err) }));
    }
    await new Promise((res) => setTimeout(res, ok ? RENEW_EVERY_MS : 500));
  }
  emitMetrics(
    { Region: deps.region },
    {
      LeaseRenewals: { unit: 'Count', values: [renewals] },
      LeaseRenewFailures: { unit: 'Count', values: [failures] },
      Takeovers: { unit: 'Count', values: [takeovers] },
      LeaseUnservedTicks: { unit: 'Count', values: [unservedTicks] },
    },
  );
  return { armed: true, renewals, takeovers };
}
