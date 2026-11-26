import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { withIdempotency, stableHash } from '@seatlock/shared/idempotency';
import { createEvent } from '../src/events.js';
import { createGaHold, createSeatHold, deriveHoldId, getHold, releaseHold } from '../src/holds.js';
import { sweepExpired } from '../src/sweeper.js';
import {
  DDB_ENDPOINT,
  REGION,
  makeTestTable,
  readGaRemaining,
  readSeats,
  testDeps,
} from './support.js';

const suite = DDB_ENDPOINT ? describe : describe.skip;

suite('holds on DynamoDB Local', () => {
  let ddb: Doc;
  let table: string;
  let drop: () => Promise<void>;
  let n = 0;
  const newEvent = () => `ev${++n}${Date.now().toString(36)}`;

  beforeAll(async () => {
    ({ ddb, table, drop } = await makeTestTable());
  });
  afterAll(async () => drop());

  async function seated(capacity = 20, blockSize = 10, owner = REGION) {
    const eventId = newEvent();
    const layout = await createEvent(ddb, table, {
      eventId,
      name: eventId,
      mode: 'SEATED',
      capacity,
      blockSize,
      ownerFor: () => owner,
    });
    return { eventId, layout };
  }

  it('holds seats atomically and marks them HELD', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const hold = await createSeatHold(deps, {
      holdId: 'h1' + eventId,
      eventId,
      buyerId: 'alice',
      seats: [
        { block: 'B001', seat: 'S001' },
        { block: 'B002', seat: 'S005' },
      ],
    });
    expect(hold.status).toBe('HELD');
    const rows = await readSeats(ddb, table, eventId, ['B001', 'B002']);
    expect(
      rows
        .filter((r) => r.status === 'HELD')
        .map((r) => `${r.block}/${r.seat}`)
        .sort(),
    ).toEqual(['B001/S001', 'B002/S005']);
  });

  it('a seat already held cannot be held again, and nothing partial is written', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    await createSeatHold(deps, {
      holdId: 'a' + eventId,
      eventId,
      buyerId: 'a',
      seats: [{ block: 'B001', seat: 'S002' }],
    });
    const err = await createSeatHold(deps, {
      holdId: 'b' + eventId,
      eventId,
      buyerId: 'b',
      seats: [
        { block: 'B001', seat: 'S003' },
        { block: 'B001', seat: 'S002' },
      ],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('SEAT_UNAVAILABLE');
    expect((err as AppError).details).toEqual({ seats: [{ block: 'B001', seat: 'S002' }] });
    const rows = await readSeats(ddb, table, eventId, ['B001']);
    expect(rows.find((r) => r.seat === 'S003')!.status).toBe('AVAILABLE'); // all-or-nothing
  });

  it('50 concurrent buyers racing for one seat: exactly one wins', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        createSeatHold(deps, {
          holdId: `r${i}${eventId}`,
          eventId,
          buyerId: `b${i}`,
          seats: [{ block: 'B002', seat: 'S007' }],
        }),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rows = await readSeats(ddb, table, eventId, ['B002']);
    expect(rows.filter((r) => r.status === 'HELD')).toHaveLength(1);
  });

  it('refuses to write seats in a block owned by another region', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated(20, 10, 'ap-south-2');
    const err = await createSeatHold(deps, {
      holdId: 'x' + eventId,
      eventId,
      buyerId: 'x',
      seats: [{ block: 'B001', seat: 'S001' }],
    }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('NOT_OWNER');
  });

  it('the same hold id twice returns the original hold (retry safety)', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const holdId = deriveHoldId('carol', 'key-123456');
    const first = await createSeatHold(deps, {
      holdId,
      eventId,
      buyerId: 'carol',
      seats: [{ block: 'B001', seat: 'S009' }],
    });
    const again = await createSeatHold(deps, {
      holdId,
      eventId,
      buyerId: 'carol',
      seats: [{ block: 'B001', seat: 'S009' }],
    });
    expect(again.holdId).toBe(first.holdId);
    expect(again.expiresAt).toBe(first.expiresAt);
  });

  it('a reused hold id for a DIFFERENT request is a conflict, never a silent success', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const holdId = 'reuse' + eventId;
    await createSeatHold(deps, {
      holdId,
      eventId,
      buyerId: 'ivy',
      seats: [{ block: 'B001', seat: 'S006' }],
    });
    const err = await createSeatHold(deps, {
      holdId,
      eventId,
      buyerId: 'ivy',
      seats: [{ block: 'B001', seat: 'S007' }],
    }).catch((e: unknown) => e);
    expect((err as AppError).code).toBe('HOLD_ID_CONFLICT');
    const rows = await readSeats(ddb, table, eventId, ['B001']);
    expect(rows.find((r) => r.seat === 'S007')!.status).toBe('AVAILABLE');
  });

  it('idempotency: 5 retries with one key -> one hold, replayed responses', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const body = { eventId, seats: [{ block: 'B001', seat: 'S004' }] };
    const run = () =>
      withIdempotency(deps, 'dave:key-abcdefgh', stableHash(body), async () => {
        const h = await createSeatHold(deps, {
          holdId: deriveHoldId('dave', 'key-abcdefgh'),
          eventId,
          buyerId: 'dave',
          seats: body.seats,
        });
        return { status: 201, body: h };
      });
    const responses = [];
    for (let i = 0; i < 5; i++) responses.push(await run());
    expect(responses.map((r) => r.replayed)).toEqual([false, true, true, true, true]);
    expect(new Set(responses.map((r) => (r.body as { holdId: string }).holdId)).size).toBe(1);

    const reused = await withIdempotency(
      deps,
      'dave:key-abcdefgh',
      stableHash({ ...body, seats: [{ block: 'B001', seat: 'S005' }] }),
      async () => ({ status: 201, body: {} }),
    ).catch((e: unknown) => e);
    expect((reused as AppError).code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('cancel frees the seats; a second cancel is a no-op', async () => {
    const { deps } = testDeps(ddb, table);
    const { eventId } = await seated();
    const h = await createSeatHold(deps, {
      holdId: 'c' + eventId,
      eventId,
      buyerId: 'erin',
      seats: [{ block: 'B001', seat: 'S001' }],
    });
    const r1 = await releaseHold(deps, h.holdId, 'CANCELLED', { buyerId: 'erin' });
    const r2 = await releaseHold(deps, h.holdId, 'CANCELLED', { buyerId: 'erin' });
    expect([r1.changed, r2.changed]).toEqual([true, false]);
    const rows = await readSeats(ddb, table, eventId, ['B001']);
    expect(rows.every((r) => r.status === 'AVAILABLE')).toBe(true);
    const wrongBuyer = await releaseHold(deps, h.holdId, 'CANCELLED', { buyerId: 'mallory' }).catch(
      (e: unknown) => e,
    );
    expect((wrongBuyer as AppError).status).toBe(404);
  });

  it('sweeper releases only expired holds and reports the lag (G5)', async () => {
    const clock = testDeps(ddb, table);
    const { eventId } = await seated();
    const early = await createSeatHold(clock.deps, {
      holdId: 'e1' + eventId,
      eventId,
      buyerId: 'f',
      seats: [{ block: 'B001', seat: 'S001' }],
    });
    clock.advance(2 * 60_000);
    const late = await createSeatHold(clock.deps, {
      holdId: 'e2' + eventId,
      eventId,
      buyerId: 'g',
      seats: [{ block: 'B001', seat: 'S002' }],
    });

    clock.advance(3 * 60_000 + 30_000); // early expired 30 s ago; late has 2 min left
    const r = await sweepExpired(clock.deps);
    expect(r.errors).toBe(0);
    expect((await getHold(clock.deps, early.holdId))!.status).toBe('RELEASED');
    expect((await getHold(clock.deps, late.holdId))!.status).toBe('HELD');
    expect(r.lagsMs).toContain(30_000);

    clock.advance(3 * 60_000);
    await sweepExpired(clock.deps);
    expect((await getHold(clock.deps, late.holdId))!.status).toBe('RELEASED');
    const rows = await readSeats(ddb, table, eventId, ['B001']);
    expect(rows.every((x) => x.status === 'AVAILABLE')).toBe(true);
  });

  it('sweeper catches up after being down for hours (watermark)', async () => {
    const clock = testDeps(ddb, table, Date.UTC(2026, 10, 27, 0, 0, 0));
    const { eventId } = await seated();
    await sweepExpired(clock.deps); // establishes the watermark
    const h = await createSeatHold(clock.deps, {
      holdId: 'w' + eventId,
      eventId,
      buyerId: 'h',
      seats: [{ block: 'B002', seat: 'S001' }],
    });
    clock.advance(3 * 3600_000); // sweeper "down" for 3 hours
    await sweepExpired(clock.deps);
    expect((await getHold(clock.deps, h.holdId))!.status).toBe('RELEASED');
  });

  it('general admission: sharded counters never go below zero under a burst', async () => {
    const { deps } = testDeps(ddb, table);
    const eventId = newEvent();
    await createEvent(ddb, table, {
      eventId,
      name: eventId,
      mode: 'GA',
      capacity: 30,
      shards: 5,
      ownerFor: () => REGION,
    });
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        createGaHold(deps, { holdId: `g${i}${eventId}`, eventId, buyerId: `u${i}`, quantity: 1 }),
      ),
    );
    const won = results.filter((r) => r.status === 'fulfilled').length;
    expect(won).toBeLessThanOrEqual(30);
    expect(await readGaRemaining(ddb, table, eventId)).toBe(30 - won);

    // Release one: capacity comes back.
    const one = results.find((r) => r.status === 'fulfilled') as PromiseFulfilledResult<{
      holdId: string;
    }>;
    await releaseHold(deps, one.value.holdId, 'CANCELLED');
    expect(await readGaRemaining(ddb, table, eventId)).toBe(30 - won + 1);
  });
});
