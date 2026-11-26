import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  assertId,
  epochOf,
  holdExpGsiPk,
  minuteBucket,
  padEpoch,
  seatPrefix,
  seatSk,
  shardOf,
  gaShardSk,
} from '../src/keys.js';

const RUNS = 10_000;

describe('key formats', () => {
  it('epoch padding sorts lexicographically exactly like numerically', () => {
    fc.assert(
      fc.property(fc.nat(999_999), fc.nat(999_999), (a, b) => {
        const lex = seatSk('S001', a) < seatSk('S001', b);
        expect(lex).toBe(a < b);
      }),
      { numRuns: RUNS },
    );
  });

  it('epochOf/shardOf invert the key builders', () => {
    fc.assert(
      fc.property(fc.nat(999_999), fc.nat(999), (e, k) => {
        expect(epochOf(seatSk('A-7', e))).toBe(e);
        expect(epochOf(gaShardSk(k, e))).toBe(e);
        expect(shardOf(gaShardSk(k, e))).toBe(k);
      }),
      { numRuns: RUNS },
    );
  });

  it('a seat prefix never matches a different seat (no S1 vs S10 bleed)', () => {
    const id = fc.stringMatching(/^[A-Za-z0-9_-]{1,10}$/);
    fc.assert(
      fc.property(id, id, fc.nat(999_999), (a, b, e) => {
        fc.pre(a !== b);
        expect(seatSk(b, e).startsWith(seatPrefix(a))).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it('rejects ids that could break key structure', () => {
    for (const bad of ['', 'a#b', 'x y', 'a/b', 'a'.repeat(41)]) {
      expect(() => assertId('seat', bad)).toThrow();
    }
    expect(() => padEpoch(-1)).toThrow();
    expect(() => padEpoch(1_000_000)).toThrow();
  });

  it('every expiry time maps to exactly one minute bucket key', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), (t) => {
        const b = minuteBucket(t);
        expect(b * 60_000 <= t && t < (b + 1) * 60_000).toBe(true);
        expect(holdExpGsiPk('ap-south-1', b)).toBe(`HOLDEXP#ap-south-1#${b}`);
      }),
      { numRuns: RUNS },
    );
  });
});
