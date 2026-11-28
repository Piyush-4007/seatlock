/**
 * Escrow protocol on DynamoDB Local (design §5). Two "regions" share one table
 * (= instant replication) and a local witness table; the clock is controlled.
 * Replication *delay* and partitions are explored by the protocol model test.
 */
import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeDocClient, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import { seatPk, seatSk } from '@seatlock/shared/keys';
import { localTableInput } from '@seatlock/shared/table';
import * as gw from '@seatlock/mock-gateway/gateway';
import {
  LEASE_MS,
  PEER_START_GRACE_MS,
  RENEW_EVERY_MS,
  WATCH_GAP_MS,
  TAKEOVER_MARGIN_MS,
  adoptSlotBlocks,
  armEvent,
  fenceStatus,
  renewOwnLease,
  watchPeer,
  type LeaseDeps,
} from '../src/escrow/lease.js';
import { handBack } from '../src/escrow/handback.js';
import { createEvent } from '../src/events.js';
import { createSeatHold, releaseHold } from '../src/holds.js';
import { createOrder, getOrder, handleWebhook, type PaymentDeps } from '../src/payments/orders.js';
import { joinQueue, type QueueDeps } from '../src/queue.js';
import { paymentWorld } from './payments-support.js';
import { DDB_ENDPOINT, makeTestTable } from './support.js';

const suite = DDB_ENDPOINT ? describe : describe.skip;

/** The peer is silent; I keep my loop running (renew + watch every 4 s) until I take over. */
async function silenceUntilTakeover(clock: { now: number }, m: LeaseDeps) {
  for (let i = 0; i < 50; i++) {
    const r = await watchPeer(m);
    if (r.action === 'TOOK_OVER') return r;
    clock.now += RENEW_EVERY_MS;
    await renewOwnLease(m);
  }
  throw new Error('no takeover after 200 s of silence');
}
const MUM = 'ap-south-1';
const HYD = 'ap-south-2';

suite('escrow protocol on DynamoDB Local', () => {
  let ddb: Doc;
  let table: string;
  let gwTable: string;
  let witnessTable: string;
  let emptyTable: string;
  let drop: () => Promise<void>;
  let n = 0;

  beforeAll(async () => {
    ({ ddb, table, drop } = await makeTestTable());
    const raw = new DynamoDBClient({
      endpoint: DDB_ENDPOINT,
      region: 'local',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    gwTable = `${table}_gw`;
    emptyTable = `${table}_peer_empty`;
    witnessTable = `${table}_witness`;
    await raw.send(new CreateTableCommand(localTableInput(gwTable)));
    await raw.send(new CreateTableCommand(localTableInput(emptyTable)));
    await raw.send(
      new CreateTableCommand({
        TableName: witnessTable,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }],
        KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
      }),
    );
  });
  afterAll(async () => drop());

  /** A fresh two-region world: own witness namespace via unique region names per test. */
  async function world(opts: { naive?: boolean; single?: boolean } = {}) {
    const id = ++n;
    const clock = { now: Date.UTC(2026, 11, 1, 10) + id * 86_400_000 };
    const mum = `${MUM}-t${id}`;
    const hyd = `${HYD}-t${id}`;
    const eventId = `esc${id}${Date.now().toString(36)}`;
    // Blocks B001, B002 owned by Mumbai; B003, B004 by Hyderabad.
    await createEvent(ddb, table, {
      eventId,
      name: eventId,
      mode: 'SEATED',
      capacity: 40,
      blockSize: 10,
      ownerFor: (i) => (i < 2 ? mum : hyd),
      ...(opts.naive ? { consistency: 'NAIVE' as const } : {}),
      ...(opts.single ? { consistency: 'SINGLE' as const } : {}),
    });
    await armEvent(ddb, table, eventId, clock.now + 3_600_000);
    const lease = (region: string, peerRegion: string): LeaseDeps => ({
      ddb,
      table,
      witness: ddb,
      witnessTable,
      region,
      peerRegion,
      now: () => clock.now,
    });
    const booking = (region: string) => ({
      ddb,
      table,
      region,
      now: () => clock.now,
      holdTtlMs: 300_000,
      fencing: true,
    });
    return { id, clock, mum, hyd, eventId, lease, booking };
  }
  const code = (e: unknown) => (e as AppError).code;

  it('a region writes seats only while its lease (fence) is valid', async () => {
    const w = await world();
    const seat = { block: 'B001', seat: 'S001' };
    const before = await createSeatHold(w.booking(w.mum), {
      holdId: `f${w.id}a`,
      eventId: w.eventId,
      buyerId: 'b',
      seats: [seat],
    }).catch((e) => e);
    expect(code(before)).toBe('REGION_FENCED'); // never renewed

    expect((await renewOwnLease(w.lease(w.mum, w.hyd))).ok).toBe(true);
    const ok = await createSeatHold(w.booking(w.mum), {
      holdId: `f${w.id}b`,
      eventId: w.eventId,
      buyerId: 'b',
      seats: [seat],
    });
    expect(ok.status).toBe('HELD');

    w.clock.now += LEASE_MS; // renewals stopped (e.g. witness unreachable)
    const after = await createSeatHold(w.booking(w.mum), {
      holdId: `f${w.id}c`,
      eventId: w.eventId,
      buyerId: 'c',
      seats: [{ block: 'B002', seat: 'S001' }],
    }).catch((e) => e);
    expect(code(after)).toBe('REGION_FENCED');
  });

  it('seat writes and lease renewals never conflict on the fence (Sprint 4 storm bug)', async () => {
    const w = await world();
    expect((await renewOwnLease(w.lease(w.mum, w.hyd))).ok).toBe(true);
    const seats = ['B001', 'B002'].flatMap((block) =>
      Array.from({ length: 10 }, (_, i) => ({ block, seat: `S${String(i + 1).padStart(3, '0')}` })),
    );
    const [renewals, holds] = await Promise.all([
      Promise.all(Array.from({ length: 5 }, () => renewOwnLease(w.lease(w.mum, w.hyd)))),
      Promise.all(
        seats.map((seat, i) =>
          createSeatHold(w.booking(w.mum), {
            holdId: `c${w.id}h${i}`,
            eventId: w.eventId,
            buyerId: `b${i}`,
            seats: [seat],
          }),
        ),
      ),
    ]);
    expect(renewals.every((r) => r.ok)).toBe(true);
    expect(holds.every((h) => h.status === 'HELD')).toBe(true);

    // A write is not started when less than the write budget is left on the lease.
    const fence = await fenceStatus(ddb, table, w.mum);
    w.clock.now = fence.validUntil - 1_000;
    const late = await createSeatHold(w.booking(w.mum), {
      holdId: `c${w.id}late`,
      eventId: w.eventId,
      buyerId: 'late',
      seats: [{ block: 'B001', seat: 'S001' }],
    }).catch((e) => e);
    expect(code(late)).toBe('REGION_FENCED');
  });

  it("a region refuses the other region's seats with a retryable NOT_OWNER (the API forwards)", async () => {
    const w = await world();
    await renewOwnLease(w.lease(w.mum, w.hyd));
    const err = (await createSeatHold(w.booking(w.mum), {
      holdId: `o${w.id}`,
      eventId: w.eventId,
      buyerId: 'b',
      seats: [{ block: 'B003', seat: 'S001' }],
    }).catch((e) => e)) as AppError;
    expect(err.code).toBe('NOT_OWNER');
    expect(err.retryable).toBe(true);
    expect(err.details).toMatchObject({ owners: [w.hyd] });
  });

  it('no takeover while the peer keeps renewing; takeover after L + margin of silence', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    for (let i = 0; i < 8; i++) {
      w.clock.now += 4_000;
      await renewOwnLease(h); // Hyderabad alive
      expect((await watchPeer(m)).action).toBe('NONE');
    }
    // Hyderabad dies: no more renewals.
    await watchPeer(m); // first sight of the final rvn
    w.clock.now += LEASE_MS + TAKEOVER_MARGIN_MS - 1;
    expect((await watchPeer(m)).action).toBe('NONE');
    w.clock.now += 2;
    const t = await watchPeer(m);
    expect(t).toMatchObject({ action: 'TOOK_OVER', blocks: 2 });

    // Hyderabad comes back: its renewal now fails and it fences itself.
    const back = await renewOwnLease(h);
    expect(back).toMatchObject({ ok: false, reason: 'TAKEN_OVER', holder: w.mum });
    expect((await fenceStatus(ddb, table, w.hyd)).status).toBe('TAKEN_OVER');
    const blocked = await createSeatHold(w.booking(w.hyd), {
      holdId: `t${w.id}x`,
      eventId: w.eventId,
      buyerId: 'z',
      seats: [{ block: 'B004', seat: 'S001' }],
    }).catch((e) => e);
    expect(['REGION_FENCED', 'NOT_OWNER']).toContain(code(blocked));
  });

  it('a new sale never takes over a healthy peer whose loop starts late (Sprint 5 drill bug)', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    // The previous sale: both alive, Mumbai watching; then the sale ends, both loops idle.
    await renewOwnLease(h);
    await watchPeer(m);
    w.clock.now += 4_000;
    await watchPeer(m);
    w.clock.now += 6 * 3_600_000; // hours later the next sale is armed
    // Mumbai's loop wakes first; Hyderabad's wakes up to a minute later.
    await renewOwnLease(m);
    expect(await watchPeer(m)).toMatchObject({ action: 'NONE', reason: 'fresh watch' });
    for (let t = 0; t < 56_000; t += RENEW_EVERY_MS) {
      w.clock.now += RENEW_EVERY_MS;
      await renewOwnLease(m);
      expect((await watchPeer(m)).action).toBe('NONE'); // before: TOOK_OVER right here
    }
    await renewOwnLease(h); // Hyderabad's loop is up
    for (let i = 0; i < 20; i++) {
      w.clock.now += RENEW_EVERY_MS;
      await renewOwnLease(m);
      await renewOwnLease(h);
      expect((await watchPeer(m)).action).toBe('NONE');
    }
    expect((await renewOwnLease(h)).ok).toBe(true);
  });

  it('a peer that never starts is taken over after the start grace + L + margin', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    await renewOwnLease(w.lease(w.hyd, w.mum)); // one old renewal, then nothing
    await renewOwnLease(m);
    const start = w.clock.now;
    const t = await silenceUntilTakeover(w.clock, m);
    expect(t.action).toBe('TOOK_OVER');
    const took = w.clock.now - start;
    expect(took).toBeGreaterThanOrEqual(PEER_START_GRACE_MS + LEASE_MS + TAKEOVER_MARGIN_MS);
    expect(took).toBeLessThan(
      PEER_START_GRACE_MS + LEASE_MS + TAKEOVER_MARGIN_MS + 2 * RENEW_EVERY_MS,
    );
  });

  it('a gap in my own watching restarts the silence clock', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(h);
    await watchPeer(m); // fresh
    w.clock.now += PEER_START_GRACE_MS;
    await renewOwnLease(h);
    await watchPeer(m); // lease moving: silence clock from here
    w.clock.now += WATCH_GAP_MS + 1; // my loop was down
    await renewOwnLease(m);
    expect(await watchPeer(m)).toMatchObject({ action: 'NONE', reason: 'fresh watch' });
  });

  it('after takeover: lazy copy-forward (free/expired -> sellable, sold/held -> not) and late writes are harmless', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    const H = w.booking(w.hyd);
    // Hyderabad: S001 sold, S002 held (will expire), S003 held (long), S004 untouched.
    const sold = await createSeatHold(H, {
      holdId: `l${w.id}a`,
      eventId: w.eventId,
      buyerId: 'a',
      seats: [{ block: 'B003', seat: 'S001' }],
    });
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: {
          pk: `EVENT#${w.eventId}#BLOCK#B003`,
          sk: 'SEAT#S001#E#000001',
          type: 'SEAT',
          status: 'SOLD',
          hold_id: sold.holdId,
          order_id: 'Oa',
        },
      }),
    );
    await createSeatHold(H, {
      holdId: `l${w.id}b`,
      eventId: w.eventId,
      buyerId: 'b',
      seats: [{ block: 'B003', seat: 'S002' }],
    });
    await createSeatHold(
      { ...H, holdTtlMs: 3_600_000 },
      {
        holdId: `l${w.id}c`,
        eventId: w.eventId,
        buyerId: 'c',
        seats: [{ block: 'B003', seat: 'S003' }],
      },
    );

    // Hyderabad dies; Mumbai takes over after L + margin of continuous watching.
    expect((await silenceUntilTakeover(w.clock, m)).action).toBe('TOOK_OVER');
    w.clock.now += 400_000; // > hold TTL (S002 expired)
    await renewOwnLease(m);

    const M = w.booking(w.mum);
    const tryHold = (seat: string, buyer: string) =>
      createSeatHold(M, {
        holdId: `l${w.id}${buyer}`,
        eventId: w.eventId,
        buyerId: buyer,
        seats: [{ block: 'B003', seat }],
      }).then(
        (x) => x.status,
        (e) => code(e),
      );
    expect(await tryHold('S001', 'x1')).toBe('SEAT_UNAVAILABLE'); // sold stays sold
    expect(await tryHold('S002', 'x2')).toBe('HELD'); // expired hold: free at epoch 2
    expect(await tryHold('S003', 'x3')).toBe('SEAT_UNAVAILABLE'); // inherited live hold
    expect(await tryHold('S004', 'x4')).toBe('HELD'); // never touched
    expect(await tryHold('S004', 'x5')).toBe('SEAT_UNAVAILABLE'); // and only once

    // A late write from Hyderabad (made before it died, replicated now) lands on epoch 1...
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: {
          pk: `EVENT#${w.eventId}#BLOCK#B003`,
          sk: 'SEAT#S004#E#000001',
          type: 'SEAT',
          status: 'AVAILABLE',
          late: true,
        },
      }),
    );
    // ...and cannot resurrect S004 at epoch 2.
    expect(await tryHold('S004', 'x6')).toBe('SEAT_UNAVAILABLE');
    const rows = await ddb.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :s)',
        ExpressionAttributeValues: { ':pk': `EVENT#${w.eventId}#BLOCK#B003`, ':s': 'SEAT#S004#' },
        ScanIndexForward: false,
      }),
    );
    expect(rows.Items![0]!.sk).toBe('SEAT#S004#E#000002');
    expect(rows.Items![0]!.status).toBe('HELD');
  });

  it('hand-back: blocks first, slot only once the home replica has caught up', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    expect((await silenceUntilTakeover(w.clock, m)).action).toBe('TOOK_OVER'); // Hyderabad stopped

    const M = w.booking(w.mum);
    const H = w.booking(w.hyd);
    const hold = (d: typeof M, seat: string, buyer: string) =>
      createSeatHold(d, {
        holdId: `hb${w.id}${buyer}`,
        eventId: w.eventId,
        buyerId: buyer,
        seats: [{ block: 'B003', seat }],
      }).then(
        (x) => x.status,
        (e) => code(e),
      );
    expect(await hold(M, 'S001', 'm1')).toBe('HELD'); // Mumbai sells Hyderabad's block

    // Replica not caught up (an empty "home" table): blocks go back, the slot does not.
    const lagging = { ...m, peerDdb: ddb, peerTable: emptyTable };
    expect((await handBack(lagging, w.hyd)).phase).toBe('RETURNED_BLOCKS');
    expect(await hold(M, 'S002', 'm2')).toBe('NOT_OWNER'); // Mumbai stopped at once
    const wait = await handBack(lagging, w.hyd);
    expect(wait.phase).toBe('WAITING_FOR_REPLICATION');
    expect((await renewOwnLease(h)).ok).toBe(false); // Hyderabad still can't sell

    // Caught up (shared table = replicated): the slot goes back.
    const done = await handBack({ ...m, peerDdb: ddb }, w.hyd);
    expect(done).toMatchObject({ phase: 'DONE', epoch: 3 });
    expect((await renewOwnLease(h)).ok).toBe(true);
    expect(await hold(H, 'S001', 'h1')).toBe('SEAT_UNAVAILABLE'); // Mumbai's hold carried over
    expect(await hold(H, 'S002', 'h2')).toBe('HELD');
    expect((await handBack({ ...m, peerDdb: ddb }, w.hyd)).phase).toBe('NOT_HOLDER');
  });

  it('hand-back racing a still-running adoption: neither undoes the other (Sprint 5 drill)', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    const t = await silenceUntilTakeover(w.clock, m);
    expect(t).toMatchObject({ action: 'TOOK_OVER', blocks: 2 });
    const takeoverEpoch = (t as { epoch: number }).epoch;
    // Operator starts the hand-back while the takeover's adoption is (still) running.
    expect((await handBack({ ...m, peerDdb: ddb }, w.hyd)).phase).toBe('RETURNED_BLOCKS');
    expect(await adoptSlotBlocks(m, w.hyd, takeoverEpoch)).toBe(0); // must not re-take them
    // The returned blocks are HANDBACK items stamped with the takeover's slot epoch.
    const heads = await ddb.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :b)',
        ExpressionAttributeValues: { ':pk': `EVENT#${w.eventId}`, ':b': 'BLOCK#B003#E#' },
      }),
    );
    expect(heads.Items!.map((i) => i.reason)).toContain('HANDBACK');
    expect((await handBack({ ...m, peerDdb: ddb }, w.hyd)).phase).toBe('DONE');
    // A LATER takeover of the same slot adopts the handed-back blocks as usual.
    expect(await adoptSlotBlocks(m, w.hyd, takeoverEpoch + 2)).toBe(2);
  });

  it('hand-back waits until my OWN sold seats are at the peer, not just the returned blocks (ADR-0016)', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    expect((await silenceUntilTakeover(w.clock, m)).action).toBe('TOOK_OVER');
    // While Hyderabad was down, Mumbai sold one of its OWN seats (e.g. confirmed DEGRADED).
    const ownSeatPk = seatPk(w.eventId, 'B001');
    await ddb.send(
      new PutCommand({
        TableName: table,
        Item: {
          pk: ownSeatPk,
          sk: seatSk('S009', 1),
          type: 'SEAT',
          status: 'SOLD',
          order_id: 'o-degraded',
        },
      }),
    );
    // Hyderabad's replica has everything except that sale.
    const lagging = {
      send: (cmd: { input: { ExpressionAttributeValues?: Record<string, unknown> } }) =>
        cmd.input.ExpressionAttributeValues?.[':pk'] === ownSeatPk
          ? Promise.resolve({ Items: [] })
          : ddb.send(cmd as never),
    } as unknown as Doc;
    const hb = { ...m, peerDdb: lagging, drainDelayMs: 0 };
    expect((await handBack(hb, w.hyd)).phase).toBe('RETURNED_BLOCKS');
    const wait = await handBack(hb, w.hyd);
    expect(wait).toMatchObject({ phase: 'WAITING_FOR_REPLICATION' });
    expect((wait as { example: string }).example).toContain('my SOLD not at peer');
    // The sale arrives: the slot goes back.
    expect((await handBack({ ...m, peerDdb: ddb, drainDelayMs: 0 }, w.hyd)).phase).toBe('DONE');
  });

  it('adoption ignores events whose sale window has ended', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    w.clock.now += 3_600_001; // the world's event was armed for 1 h
    expect(await adoptSlotBlocks(m, w.hyd, 99)).toBe(0);
  });

  it('release never touches a seat record from an older epoch', async () => {
    const w = await world();
    const m = w.lease(w.mum, w.hyd);
    const h = w.lease(w.hyd, w.mum);
    await renewOwnLease(m);
    await renewOwnLease(h);
    const old = await createSeatHold(w.booking(w.hyd), {
      holdId: `r${w.id}`,
      eventId: w.eventId,
      buyerId: 'r',
      seats: [{ block: 'B004', seat: 'S009' }],
    });
    await watchPeer(m);
    w.clock.now += 400_000;
    await renewOwnLease(m);
    await watchPeer(m);
    const r = await releaseHold(w.booking(w.mum), old.holdId, 'EXPIRED', { onlyIfExpired: true });
    expect(r.changed).toBe(true);
    const seat = await ddb.send(
      new GetCommand({
        TableName: table,
        Key: { pk: `EVENT#${w.eventId}#BLOCK#B004`, sk: 'SEAT#S009#E#000001' },
      }),
    );
    expect(seat.Item!.status).toBe('HELD'); // untouched epoch-1 record; epoch 2 treats it as expired
  });

  describe('replicate-before-confirm', () => {
    async function paidOrder(peerTable: string, heldByMe = false, single = false) {
      const w = await world({ single });
      await renewOwnLease(w.lease(w.mum, w.hyd));
      const pw = paymentWorld(ddb, table, gwTable, { region: w.mum, startMs: w.clock.now });
      pw.clock.now = w.clock.now;
      const d: PaymentDeps = {
        ...pw.deps,
        now: () => w.clock.now,
        fencing: true,
        replicationWaitMs: 300,
        peer: {
          region: w.hyd,
          ddb: peerTable === table ? ddb : makeDocClient({ endpoint: DDB_ENDPOINT! }),
          heldByMe: async () => heldByMe,
          ownSlotMine: async () => true,
        },
      };
      if (peerTable !== table) d.peer!.ddb = scopedTo(peerTable);
      const hold = await createSeatHold(d, {
        holdId: `c${w.id}`,
        eventId: w.eventId,
        buyerId: 'buyer1',
        seats: [{ block: 'B001', seat: 'S005' }],
      });
      const order = await createOrder(d, hold.holdId, 'buyer1');
      await gw.pay(pw.gateway, order.intentId!, order.clientSecret!);
      return { w, d, pw, order };
    }
    /** A Doc client whose reads target another table name (stands in for "the peer replica"). */
    function scopedTo(name: string): Doc {
      const inner = makeDocClient({ endpoint: DDB_ENDPOINT! });
      return {
        send: (cmd: { input: { TableName?: string } }) => {
          cmd.input.TableName = name;
          return inner.send(cmd as never);
        },
      } as unknown as Doc;
    }

    it('peer replica has it -> CONFIRMED (REPLICATED)', async () => {
      const { d, pw, order } = await paidOrder(table);
      for (const x of pw.outbox.splice(0)) await handleWebhook(d, x.event);
      const o = (await getOrder(d, order.orderId))!;
      expect(o.state).toBe('CONFIRMED');
      const raw = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `ORDER#${order.orderId}`, sk: 'META' } }),
      );
      expect(raw.Item!.confirmed_mode).toBe('REPLICATED');
    });

    it('peer replica lacks it -> stays CONFIRMING and the webhook is retried (never told early)', async () => {
      const { d, pw, order } = await paidOrder(emptyTable);
      const evts = pw.outbox.splice(0);
      const err = await handleWebhook(d, evts[0]!.event).catch((e) => e);
      expect(code(err)).toBe('CONFIRM_PENDING_REPLICATION');
      expect((await getOrder(d, order.orderId))!.state).toBe('CONFIRMING');
    });

    it('replication-delay drill hook: pending while the simulated lag lasts, then CONFIRMED', async () => {
      const { w, d, pw, order } = await paidOrder(table);
      d.simulatedReplicationLagMs = () => 5_000;
      const evts = pw.outbox.splice(0);
      const err = await handleWebhook(d, evts[0]!.event).catch((e) => e);
      expect(code(err)).toBe('CONFIRM_PENDING_REPLICATION');
      expect((await getOrder(d, order.orderId))!.state).toBe('CONFIRMING');
      w.clock.now += 5_000; // the lag has passed: the retry sees the peer replica
      await handleWebhook(d, evts[0]!.event);
      expect((await getOrder(d, order.orderId))!.state).toBe('CONFIRMED');
    });

    it('baseline B1 (SINGLE): confirmed at once, without waiting for the other region', async () => {
      const { d, pw, order } = await paidOrder(emptyTable, false, true);
      for (const x of pw.outbox.splice(0)) await handleWebhook(d, x.event);
      const raw = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `ORDER#${order.orderId}`, sk: 'META' } }),
      );
      expect(raw.Item!.state).toBe('CONFIRMED');
      expect(raw.Item!.confirmed_mode).toBe('SINGLE_REGION');
    });

    it('peer gone and its slot held by me -> CONFIRMED (DEGRADED)', async () => {
      const { d, pw, order } = await paidOrder(emptyTable, true);
      for (const x of pw.outbox.splice(0)) await handleWebhook(d, x.event);
      const raw = await ddb.send(
        new GetCommand({ TableName: table, Key: { pk: `ORDER#${order.orderId}`, sk: 'META' } }),
      );
      expect(raw.Item!.state).toBe('CONFIRMED');
      expect(raw.Item!.confirmed_mode).toBe('DEGRADED');
    });
  });

  it('NAIVE baseline: any region writes any seat, no fence (this is what oversells)', async () => {
    const w = await world({ naive: true });
    const H = { ...w.booking(w.hyd) }; // never renewed a lease, Mumbai-owned block
    const h = await createSeatHold(H, {
      holdId: `n${w.id}`,
      eventId: w.eventId,
      buyerId: 'n',
      seats: [{ block: 'B001', seat: 'S001' }],
    });
    expect(h.status).toBe('HELD');
  });

  it('two regions draw positions from disjoint queue shards: all unique', async () => {
    const w = await world();
    const q = (region: string, idx: number): QueueDeps => ({
      ...w.booking(region),
      admissionKey: async () => 'k',
      regionIndex: idx,
      regionCount: 2,
    });
    const joins = await Promise.all([
      ...Array.from({ length: 60 }, () => joinQueue(q(w.mum, 0), w.eventId)),
      ...Array.from({ length: 60 }, () => joinQueue(q(w.hyd, 1), w.eventId)),
    ]);
    expect(new Set(joins.map((j) => j.position)).size).toBe(120);
  });
});
