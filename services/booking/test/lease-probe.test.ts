import { describe, expect, it } from 'vitest';
import { SELF_PROBE_FAILURES_TO_STOP, probeOk, selfProbeGate } from '../src/escrow/lease.js';

describe('serving-health gate on lease renewal (ADR-0014)', () => {
  const R = 'ap-south-1';
  it('counts only our own handler answering for our region', () => {
    expect(probeOk(200, { ok: true, region: R }, R)).toBe(true);
    expect(probeOk(503, { ok: false, region: R, fence: { status: 'TAKEN_OVER' } }, R)).toBe(true);
    expect(probeOk(429, { message: 'Too Many Requests' }, R)).toBe(true);
    expect(probeOk(500, { message: 'Internal Server Error' }, R)).toBe(false); // throttled Lambda
    expect(probeOk(503, { message: 'Service Unavailable' }, R)).toBe(false); // not our handler
    expect(probeOk(200, { region: 'ap-south-2' }, R)).toBe(false);
    expect(probeOk(200, null, R)).toBe(false);
  });

  it('tolerates one flaky probe, stops renewing after two in a row, recovers at once', () => {
    let f = 0;
    const step = (ok: boolean) => {
      const g = selfProbeGate(f, ok);
      f = g.failures;
      return g.serve;
    };
    expect(step(false)).toBe(true); // one flake: keep renewing
    expect(step(true)).toBe(true);
    expect(step(false)).toBe(true);
    expect(step(false)).toBe(false); // dead API: let the fence lapse
    expect(step(false)).toBe(false);
    expect(step(true)).toBe(true);
    expect(SELF_PROBE_FAILURES_TO_STOP * 4_000).toBeLessThan(15_000 - 2_000); // within the fence
  });
});
