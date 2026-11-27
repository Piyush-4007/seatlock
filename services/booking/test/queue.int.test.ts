import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { verifyAdmission } from '@seatlock/shared/tokens';
import { createEvent } from '../src/events.js';
import { createSeatHold, releaseHold } from '../src/holds.js';
import { admittedUpTo, joinQueue, queueStatus, type QueueDeps } from '../src/queue.js';
import { DDB_ENDPOINT, REGION, makeTestTable } from './support.js';

const suite = DDB_ENDPOINT ? describe : describe.skip;
const KEY = 'queue-test-key';

suite('waiting room on DynamoDB Local', () => {
  let ddb: Doc;
  let table: string;
  let drop: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    ({ ddb, table, drop } = await makeTestTable());
  });
  afterAll(async () => drop());

  async function setup(opts: { shards: number; rate: number; burst: number; openInMs?: number }) {
    const clock = { now: Date.UTC(2026, 10, 28, 12) };
    const d: QueueDeps = {
      ddb,
      table,
      region: REGION,
      now: () => clock.now,
      holdTtlMs: 300_000,
      admissionKey: async () => KEY,
    };
    const eventId = `q${++n}${Date.now().toString(36)}`;
    await createEvent(ddb, table, {
      eventId,
      name: eventId,
      mode: 'SEATED',
      capacity: 20,
      blockSize: 10,
      ownerFor: () => REGION,
      queueShards: opts.shards,
      admitRate: opts.rate,
      admitBurst: opts.burst,
      saleOpenAt: clock.now + (opts.openInMs ?? 0),
    });
    return { d, clock, eventId };
  }

  it.each([1, 8])('200 concurrent joins get 200 unique positions (%i shard(s))', async (shards) => {
    const { d, eventId } = await setup({ shards, rate: 10, burst: 10 });
    const joins = await Promise.all(Array.from({ length: 200 }, () => joinQueue(d, eventId)));
    const positions = joins.map((j) => j.position);
    expect(new Set(positions).size).toBe(200);
    expect(new Set(joins.map((j) => j.buyerId)).size).toBe(200);
    if (shards === 1) expect([...positions].sort((a, b) => a - b)).toEqual([...Array(200).keys()]);
  });

  it('admits in position order at the configured rate', async () => {
    const { d, clock, eventId } = await setup({ shards: 1, rate: 2, burst: 3 });
    const joins: Awaited<ReturnType<typeof joinQueue>>[] = [];
    for (let i = 0; i < 10; i++) joins.push(await joinQueue(d, eventId));
    const admitted = async () =>
      (await Promise.all(joins.map((j) => queueStatus(d, j.ticket)))).filter(
        (s) => s.state === 'ADMITTED',
      ).length;
    expect(await admitted()).toBe(3); // burst
    clock.now += 2_000;
    expect(await admitted()).toBe(7); // + 2/s * 2 s
    clock.now += 10_000;
    expect(await admitted()).toBe(10);
  });

  it('nobody is admitted before the sale opens; waiting answers carry a position and ETA', async () => {
    const { d, eventId } = await setup({ shards: 1, rate: 1, burst: 1, openInMs: 60_000 });
    const j = await joinQueue(d, eventId);
    const s = await queueStatus(d, j.ticket);
    expect(s.state).toBe('WAITING');
    if (s.state === 'WAITING') expect(s.etaSeconds).toBeGreaterThanOrEqual(60);
  });

  /** Change the position field (index 3) to something it is not: a real forgery. */
  const forge = (t: string) => {
    const p = t.split('.');
    p[3] = String(Number(p[3]) + 1000);
    return p.join('.');
  };

  it('a forged ticket is rejected; an admission token is bound to event + buyer', async () => {
    const { d, eventId } = await setup({ shards: 1, rate: 100, burst: 100 });
    const j = await joinQueue(d, eventId);
    expect(
      ((await queueStatus(d, forge(j.ticket)).catch((e: unknown) => e)) as AppError).code,
    ).toBe('BAD_TICKET');
    const s = await queueStatus(d, j.ticket);
    expect(s.state).toBe('ADMITTED');
    if (s.state !== 'ADMITTED') return;
    const a = verifyAdmission(KEY, s.admissionToken, Math.floor(d.now() / 1000))!;
    expect(a.eventId).toBe(eventId);
    expect(a.buyerId).toBe(j.buyerId);
  });

  it('one admission = one successful hold; a failed attempt does not burn it', async () => {
    const { d, eventId } = await setup({ shards: 1, rate: 100, burst: 100 });
    // Someone else takes S001 first.
    await createSeatHold(d, {
      holdId: `x${n}`,
      eventId,
      buyerId: 'other',
      seats: [{ block: 'B001', seat: 'S001' }],
    });
    const s = await queueStatus(d, (await joinQueue(d, eventId)).ticket);
    if (s.state !== 'ADMITTED') throw new Error('expected admission');
    const a = verifyAdmission(KEY, s.admissionToken, Math.floor(d.now() / 1000))!;
    const base = { eventId, buyerId: a.buyerId, admissionNonce: a.nonce };

    const fail = await createSeatHold(d, {
      ...base,
      holdId: `h1${n}`,
      seats: [{ block: 'B001', seat: 'S001' }],
    }).catch((e: unknown) => e);
    expect((fail as AppError).code).toBe('SEAT_UNAVAILABLE'); // admission still unused
    const ok = await createSeatHold(d, {
      ...base,
      holdId: `h2${n}`,
      seats: [{ block: 'B001', seat: 'S002' }],
    });
    expect(ok.status).toBe('HELD');
    const retry = await createSeatHold(d, {
      ...base,
      holdId: `h2${n}`,
      seats: [{ block: 'B001', seat: 'S002' }],
    });
    expect(retry.holdId).toBe(ok.holdId); // idempotent retry is fine
    const second = await createSeatHold(d, {
      ...base,
      holdId: `h3${n}`,
      seats: [{ block: 'B001', seat: 'S003' }],
    }).catch((e: unknown) => e);
    expect((second as AppError).code).toBe('ADMISSION_ALREADY_USED');
    await releaseHold(d, ok.holdId, 'CANCELLED');
    const afterCancel = await createSeatHold(d, {
      ...base,
      holdId: `h4${n}`,
      seats: [{ block: 'B001', seat: 'S004' }],
    }).catch((e: unknown) => e);
    expect((afterCancel as AppError).code).toBe('ADMISSION_ALREADY_USED'); // no hoarding by cancel + re-hold
  });

  it('admittedUpTo is monotonic in time', () => {
    const cfg = {
      shards: 1,
      admitRate: 3.5,
      admitBurst: 10,
      saleOpenAtMs: 1000,
      admissionTtlS: 600,
    };
    let prev = -Infinity;
    for (let t = 0; t < 60_000; t += 137) {
      const a = admittedUpTo(cfg, t);
      expect(a).toBeGreaterThanOrEqual(prev);
      prev = a;
    }
  });
});
