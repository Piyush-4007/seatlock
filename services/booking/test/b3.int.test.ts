import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { b3Confirm, b3Hold, type B3Deps } from '../src/b3.js';
import { DDB_ENDPOINT, makeTestTable } from './support.js';

const suite = DDB_ENDPOINT ? describe : describe.skip;

suite('baseline B3: seat claim on one strongly consistent table', () => {
  let ddb: Doc;
  let table: string;
  let drop: () => Promise<void>;
  const clock = { now: Date.UTC(2026, 10, 29, 10) };
  const d = (): B3Deps => ({
    ddb,
    table,
    region: 'ap-south-1',
    now: () => clock.now,
    holdTtlMs: 300_000,
  });
  const code = (e: unknown) => (e instanceof AppError ? e.code : String(e));
  let n = 0;
  const ev = () => `b3t${++n}`;

  beforeAll(async () => ({ ddb, table, drop } = await makeTestTable()));
  afterAll(async () => drop());

  it('one hold per seat; only that hold can sell it', async () => {
    const e = ev();
    const h = await b3Hold(d(), { eventId: e, block: 'B001', seat: 'S001', buyerId: 'a' });
    expect(
      code(
        await b3Hold(d(), { eventId: e, block: 'B001', seat: 'S001', buyerId: 'b' }).catch(
          (x) => x,
        ),
      ),
    ).toBe('SEAT_UNAVAILABLE');
    expect(
      code(
        await b3Confirm(d(), { eventId: e, block: 'B001', seat: 'S001', holdId: 'other' }).catch(
          (x) => x,
        ),
      ),
    ).toBe('HOLD_NOT_AVAILABLE');
    expect(
      await b3Confirm(d(), { eventId: e, block: 'B001', seat: 'S001', holdId: h.holdId }),
    ).toEqual({ state: 'CONFIRMED' });
    expect(
      code(
        await b3Hold(d(), { eventId: e, block: 'B001', seat: 'S001', buyerId: 'c' }).catch(
          (x) => x,
        ),
      ),
    ).toBe('SEAT_UNAVAILABLE');
  });

  it('an expired hold can be taken over, and the old hold can no longer sell', async () => {
    const e = ev();
    const old = await b3Hold(d(), { eventId: e, block: 'B001', seat: 'S002', buyerId: 'a' });
    clock.now += 300_001;
    const fresh = await b3Hold(d(), { eventId: e, block: 'B001', seat: 'S002', buyerId: 'b' });
    expect(
      code(
        await b3Confirm(d(), { eventId: e, block: 'B001', seat: 'S002', holdId: old.holdId }).catch(
          (x) => x,
        ),
      ),
    ).toBe('HOLD_NOT_AVAILABLE');
    expect(
      (await b3Confirm(d(), { eventId: e, block: 'B001', seat: 'S002', holdId: fresh.holdId }))
        .state,
    ).toBe('CONFIRMED');
  });

  it('50 concurrent buyers, one seat: exactly one wins', async () => {
    const e = ev();
    const r = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        b3Hold(d(), { eventId: e, block: 'B001', seat: 'S003', buyerId: `b${i}` }),
      ),
    );
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  });
});
