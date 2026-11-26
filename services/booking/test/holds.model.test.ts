/**
 * Model-based property test (fast-check): random sequences of holds, concurrent
 * races, cancels, clock jumps and sweeps run against the real implementation on
 * DynamoDB Local and against a tiny reference model. After every step the real
 * table must agree with the model and the invariants must hold:
 *
 *   I1  a seat is HELD  <=>  exactly one active hold covers it (no double hold)
 *   I2  available + held seats == capacity
 *   I3  GA remaining + quantity in active GA holds == GA capacity (never < 0)
 *   I4  no hold survives a sweep after its expiry (G5, model time)
 */
import fc from 'fast-check';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { createEvent } from '../src/events.js';
import {
  createGaHold,
  createSeatHold,
  getHold,
  releaseHold,
  type BookingDeps,
} from '../src/holds.js';
import { sweepExpired } from '../src/sweeper.js';
import { DDB_ENDPOINT, REGION, makeTestTable, readGaRemaining, readSeats } from './support.js';

const RUNS = Number(process.env.PROPERTY_RUNS ?? 100);
const BLOCKS = ['B001', 'B002'];
const SEATS = BLOCKS.flatMap((block) =>
  ['S001', 'S002', 'S003', 'S004', 'S005'].map((seat) => ({ block, seat })),
);
const CAPACITY = SEATS.length;
const GA_CAPACITY = 6;
const TTL = 5 * 60_000;
const key = (s: { block: string; seat: string }) => `${s.block}/${s.seat}`;

interface ModelHold {
  holdId: string;
  buyerId: string;
  seats: string[];
  ga: number;
  expiresAt: number;
}
interface Model {
  run: number;
  now: number;
  holder: Map<string, string>; // seat -> holdId
  holds: Map<string, ModelHold>; // active only
  gaHeld: number;
  seq: number;
}
interface Real {
  deps: BookingDeps;
  eventId: string;
  gaEventId: string;
  clock: { now: number };
}

async function checkInvariants(m: Model, r: Real, ddb: Doc, table: string) {
  const rows = await readSeats(ddb, table, r.eventId, BLOCKS);
  expect(rows).toHaveLength(CAPACITY);
  for (const row of rows) {
    const k = key(row);
    const modelHolder = m.holder.get(k);
    if (modelHolder) {
      expect(row.status, `seat ${k}`).toBe('HELD');
      expect(row.holdId, `seat ${k} holder`).toBe(modelHolder);
    } else {
      expect(row.status, `seat ${k}`).toBe('AVAILABLE');
    }
  }
  const held = rows.filter((x) => x.status === 'HELD').length;
  expect(held + rows.filter((x) => x.status === 'AVAILABLE').length).toBe(CAPACITY); // I2
  const remaining = await readGaRemaining(ddb, table, r.gaEventId);
  expect(remaining).toBeGreaterThanOrEqual(0);
  expect(remaining + m.gaHeld).toBe(GA_CAPACITY); // I3
}

function applyHold(m: Model, holdId: string, buyerId: string, seats: string[], ga: number) {
  m.holds.set(holdId, { holdId, buyerId, seats, ga, expiresAt: m.now + TTL });
  for (const s of seats) m.holder.set(s, holdId);
  m.gaHeld += ga;
}
function applyRelease(m: Model, holdId: string) {
  const h = m.holds.get(holdId);
  if (!h) return;
  for (const s of h.seats) m.holder.delete(s);
  m.gaHeld -= h.ga;
  m.holds.delete(holdId);
}

const suite = DDB_ENDPOINT ? describe : describe.skip;

suite(`model-based property test (${RUNS} runs, DynamoDB Local)`, () => {
  let ddb: Doc;
  let table: string;
  let drop: () => Promise<void>;
  let runNo = 0;

  beforeAll(async () => {
    ({ ddb, table, drop } = await makeTestTable());
  });
  afterAll(async () => drop());

  const seatSet = fc.uniqueArray(fc.integer({ min: 0, max: CAPACITY - 1 }), {
    minLength: 1,
    maxLength: 3,
  });

  class HoldSeats implements fc.AsyncCommand<Model, Real> {
    constructor(readonly seats: number[]) {}
    check = () => true;
    async run(m: Model, r: Real) {
      const seats = this.seats.map((i) => SEATS[i]!);
      const holdId = `r${m.run}h${++m.seq}`;
      const allFree = seats.every((s) => !m.holder.has(key(s)));
      const res = await createSeatHold(r.deps, {
        holdId,
        eventId: r.eventId,
        buyerId: holdId,
        seats,
      }).catch((e: unknown) => e);
      if (allFree) {
        expect(res, 'free seats must be holdable').not.toBeInstanceOf(Error);
        applyHold(m, holdId, holdId, seats.map(key), 0);
      } else {
        expect((res as AppError).code).toBe('SEAT_UNAVAILABLE');
      }
      await checkInvariants(m, r, ddb, table);
    }
    toString = () => `HoldSeats(${this.seats})`;
  }

  class Race implements fc.AsyncCommand<Model, Real> {
    constructor(readonly attempts: number[][]) {}
    check = () => true;
    async run(m: Model, r: Real) {
      const tries = this.attempts.map((idx) => ({
        holdId: `r${m.run}h${++m.seq}`,
        seats: idx.map((i) => SEATS[i]!),
      }));
      const out = await Promise.allSettled(
        tries.map((t) =>
          createSeatHold(r.deps, {
            holdId: t.holdId,
            eventId: r.eventId,
            buyerId: t.holdId,
            seats: t.seats,
          }),
        ),
      );
      const winners = tries.filter((_, i) => out[i]!.status === 'fulfilled');
      const claimed = new Set<string>();
      for (const w of winners) {
        for (const s of w.seats.map(key)) {
          expect(m.holder.has(s), `winner took an already-held seat ${s}`).toBe(false);
          expect(claimed.has(s), `two winners share seat ${s}`).toBe(false);
          claimed.add(s);
        }
        applyHold(m, w.holdId, w.holdId, w.seats.map(key), 0);
      }
      for (const [i, o] of out.entries()) {
        if (o.status === 'rejected') {
          expect(['SEAT_UNAVAILABLE', 'CONFLICT']).toContain((o.reason as AppError).code);
          void i;
        }
      }
      await checkInvariants(m, r, ddb, table);
    }
    toString = () => `Race(${JSON.stringify(this.attempts)})`;
  }

  class HoldGa implements fc.AsyncCommand<Model, Real> {
    check = () => true;
    async run(m: Model, r: Real) {
      const holdId = `r${m.run}h${++m.seq}`;
      const res = await createGaHold(r.deps, {
        holdId,
        eventId: r.gaEventId,
        buyerId: holdId,
        quantity: 1,
      }).catch((e: unknown) => e);
      if (m.gaHeld < GA_CAPACITY) {
        expect(res, 'GA stock left must be holdable').not.toBeInstanceOf(Error);
        applyHold(m, holdId, holdId, [], 1);
      } else {
        expect((res as AppError).code).toBe('SOLD_OUT');
      }
      await checkInvariants(m, r, ddb, table);
    }
    toString = () => 'HoldGa(1)';
  }

  class Cancel implements fc.AsyncCommand<Model, Real> {
    constructor(readonly pick: number) {}
    check = (m: Readonly<Model>) => m.holds.size > 0;
    async run(m: Model, r: Real) {
      const ids = [...m.holds.keys()];
      const holdId = ids[this.pick % ids.length]!;
      const h = m.holds.get(holdId)!;
      const res = await releaseHold(r.deps, holdId, 'CANCELLED', { buyerId: h.buyerId });
      expect(res.status).toBe('RELEASED');
      applyRelease(m, holdId);
      await checkInvariants(m, r, ddb, table);
    }
    toString = () => `Cancel(${this.pick})`;
  }

  class Advance implements fc.AsyncCommand<Model, Real> {
    constructor(readonly ms: number) {}
    check = () => true;
    async run(m: Model, r: Real) {
      m.now += this.ms;
      r.clock.now = m.now;
    }
    toString = () => `Advance(${this.ms})`;
  }

  class Sweep implements fc.AsyncCommand<Model, Real> {
    check = () => true;
    async run(m: Model, r: Real) {
      const res = await sweepExpired(r.deps);
      expect(res.errors).toBe(0);
      const expired = [...m.holds.values()].filter((h) => h.expiresAt <= m.now);
      expect(res.released).toBe(expired.length);
      for (const h of expired) {
        expect((await getHold(r.deps, h.holdId))!.status).toBe('RELEASED'); // I4
        applyRelease(m, h.holdId);
      }
      await checkInvariants(m, r, ddb, table);
    }
    toString = () => 'Sweep';
  }

  const commands = [
    seatSet.map((s) => new HoldSeats(s)),
    fc.array(seatSet, { minLength: 2, maxLength: 4 }).map((a) => new Race(a)),
    fc.constant(new HoldGa()),
    fc.nat().map((p) => new Cancel(p)),
    fc.integer({ min: 0, max: 4 * 60_000 }).map((ms) => new Advance(ms)),
    fc.constant(new Sweep()),
  ];

  it(
    'implementation matches the model and invariants I1-I4 hold',
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.commands(commands, { maxCommands: 20 }), async (cmds) => {
          const run = ++runNo;
          const start = Date.UTC(2026, 10, 26) + run * 86_400_000; // fresh day per run: isolated sweep buckets
          const clock = { now: start };
          const region = `${REGION}-m${run}`; // isolated sweeper watermark per run
          const eventId = `m${run}${Date.now().toString(36)}`;
          const gaEventId = `${eventId}g`;
          await createEvent(ddb, table, {
            eventId,
            name: eventId,
            mode: 'SEATED',
            capacity: CAPACITY,
            blockSize: 5,
            ownerFor: () => region,
          });
          await createEvent(ddb, table, {
            eventId: gaEventId,
            name: gaEventId,
            mode: 'GA',
            capacity: GA_CAPACITY,
            shards: 2,
            ownerFor: () => region,
          });
          const deps: BookingDeps = { ddb, table, region, now: () => clock.now, holdTtlMs: TTL };
          await sweepExpired(deps); // set watermark
          const model: Model = {
            run,
            now: start,
            holder: new Map(),
            holds: new Map(),
            gaHeld: 0,
            seq: 0,
          };
          await fc.asyncModelRun(
            () => ({ model, real: { deps, eventId, gaEventId, clock } }),
            cmds,
          );
        }),
        { numRuns: RUNS },
      );
    },
    60_000 + RUNS * 1_000,
  ); // ~0.2 s per run locally; generous for slower CI runners
});
