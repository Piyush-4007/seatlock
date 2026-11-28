import { describe, expect, it } from 'vitest';
import { CHAOS_ENABLED, NO_CHAOS, chaos, parseChaos, refreshChaos } from '../src/chaos.js';

describe('drill fault injection (src/chaos.ts)', () => {
  it('is off unless deployed with SEATLOCK_CHAOS=1, and then never reads the table', async () => {
    expect(CHAOS_ENABLED).toBe(false);
    const ddb = {
      send: () => {
        throw new Error('must not read');
      },
    };
    expect(await refreshChaos(ddb as never, 't', 'ap-south-1')).toBe(NO_CHAOS);
    expect(chaos()).toBe(NO_CHAOS);
  });

  it('parses the knobs and ignores anything malformed', () => {
    expect(parseChaos(undefined)).toEqual(NO_CHAOS);
    expect(
      parseChaos({
        clock_offset_ms: -30_000,
        lease_clock_offset_ms: 30_000,
        witness_blocked: true,
        replication_lag_ms: 'x',
      }),
    ).toEqual({
      clockOffsetMs: -30_000,
      leaseClockOffsetMs: 30_000,
      witnessBlocked: true,
      replicationLagMs: 0,
    });
    expect(parseChaos({ witness_blocked: 'true' }).witnessBlocked).toBe(false);
  });
});
