/**
 * Test-mode fault injection for the Sprint 5 drills (chaos/set-chaos.ts writes the knobs).
 *
 * OFF unless the stack was deployed with SEATLOCK_CHAOS=1 (CI never sets it): then every
 * function behaves exactly as without this module and never reads the item. When on,
 * the knobs live in one table item per region (`CHAOS#<region>` / META), re-read at most
 * every 2 s, so a drill can change them without a redeploy.
 *
 *  - clockOffsetMs       every function in the region reads a shifted clock (cross-region skew)
 *  - leaseClockOffsetMs  extra shift for the lease loop only (lease host vs API host skew)
 *  - witnessBlocked      the lease loop can't reach the witness (renew + watch fail)
 *  - replicationLagMs    replicate-before-confirm acts as if the peer replica is this far behind
 */
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import type { Doc } from '@seatlock/shared/ddb';
import { META } from '@seatlock/shared/keys';

export interface Chaos {
  clockOffsetMs: number;
  leaseClockOffsetMs: number;
  witnessBlocked: boolean;
  replicationLagMs: number;
}

export const NO_CHAOS: Chaos = Object.freeze({
  clockOffsetMs: 0,
  leaseClockOffsetMs: 0,
  witnessBlocked: false,
  replicationLagMs: 0,
});

export const CHAOS_ENABLED = process.env.SEATLOCK_CHAOS === '1';
export const chaosKey = (region: string) => ({ pk: `CHAOS#${region}`, sk: META });

let current: Chaos = NO_CHAOS;
let readAt = 0;

/** The knobs as last read (NO_CHAOS when disabled). Synchronous, for clocks. */
export const chaos = (): Chaos => current;

/** Re-read the knobs if older than 2 s. A failed read keeps the previous value. */
export async function refreshChaos(ddb: Doc, table: string, region: string): Promise<Chaos> {
  if (!CHAOS_ENABLED) return NO_CHAOS;
  if (Date.now() - readAt < 2_000) return current;
  readAt = Date.now();
  try {
    const r = await ddb.send(new GetCommand({ TableName: table, Key: chaosKey(region) }));
    current = parseChaos(r.Item);
  } catch {
    /* keep the previous knobs */
  }
  return current;
}

export function parseChaos(item: Record<string, unknown> | undefined): Chaos {
  if (!item) return NO_CHAOS;
  const num = (k: string) => (typeof item[k] === 'number' ? (item[k] as number) : 0);
  return {
    clockOffsetMs: num('clock_offset_ms'),
    leaseClockOffsetMs: num('lease_clock_offset_ms'),
    witnessBlocked: item.witness_blocked === true,
    replicationLagMs: num('replication_lag_ms'),
  };
}

/** The region's (possibly shifted) business clock. */
export const regionNow = () => Date.now() + current.clockOffsetMs;
/** The lease loop's (possibly shifted) clock. */
export const leaseNow = () => Date.now() + current.clockOffsetMs + current.leaseClockOffsetMs;
