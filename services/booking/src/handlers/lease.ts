import { makeDocClient } from '@seatlock/shared/ddb';
import { emitMetrics } from '@seatlock/shared/metrics';
import {
  RENEW_EVERY_MS,
  isArmed,
  renewOwnLease,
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
  now: () => Date.now(),
};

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
  while (Date.now() - start < 55_000) {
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
    },
  );
  return { armed: true, renewals, takeovers };
}
