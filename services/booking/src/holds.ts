import { createHash } from 'node:crypto';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from '@aws-sdk/lib-dynamodb';
import { cancellationReasons, type Doc } from '@seatlock/shared/ddb';
import { AppError } from '@seatlock/shared/errors';
import {
  META,
  blockPrefix,
  blockSk,
  epochOf,
  eventPk,
  gaPk,
  gaShardSk,
  holdExpGsiPk,
  holdPk,
  minuteBucket,
  seatPk,
  seatPrefix,
  seatSk,
  shardOf,
} from '@seatlock/shared/keys';

type TxItem = NonNullable<TransactWriteCommandInput['TransactItems']>[number];

export const MAX_SEATS_PER_HOLD = 10;
/** Hold items outlive their expiry so the sweeper (not TTL) is what frees seats. */
const HOLD_RETENTION_S = 7 * 24 * 3600;

export interface BookingDeps {
  ddb: Doc;
  table: string;
  /** This region's name, e.g. ap-south-1. Only blocks owned by it are written here. */
  region: string;
  now: () => number;
  holdTtlMs: number;
  random?: () => number;
  /**
   * Runs before a HELD hold is released (Sprint 2: settle its order with the gateway).
   * Return false to keep the hold (e.g. it was just paid and is now SOLD).
   */
  beforeRelease?: (hold: Hold) => Promise<boolean>;
  /**
   * Escrow (Sprint 4): every seat write first checks this region's fence
   * (`FENCE#<region>.valid_until`, kept alive by the lease Lambda) on this region's clock.
   */
  fencing?: boolean;
  /** Reuse a positive fence read for this long (ms). 0 = read every time (tests). */
  fenceCacheMs?: number;
}

export interface SeatRef {
  block: string;
  seat: string;
}

export type HoldStatus = 'HELD' | 'RELEASED' | 'SOLD';
export type ReleaseReason = 'CANCELLED' | 'EXPIRED';

export interface Hold {
  holdId: string;
  eventId: string;
  kind: 'SEATED' | 'GA';
  seats: (SeatRef & { epoch: number })[];
  ga?: { shard: number; epoch: number; quantity: number };
  buyerId: string;
  region: string;
  status: HoldStatus;
  createdAt: number;
  expiresAt: number;
  releasedReason?: ReleaseReason;
  releasedAt?: number;
  /** Set once an order is created for this hold (Sprint 2). */
  orderId?: string;
}

/** Hold id derived from (buyer, idempotency key): a duplicate request can't create a second hold. */
export function deriveHoldId(buyerId: string, idempotencyKey: string): string {
  return createHash('sha256')
    .update(`${buyerId}\u0000${idempotencyKey}`)
    .digest('base64url')
    .replace(/[^A-Za-z0-9]/g, '')
    .slice(0, 24);
}

// ---------------------------------------------------------------------------
// Ownership (single writer per block per epoch, docs/design.md §5.1)
// ---------------------------------------------------------------------------

interface BlockOwnership {
  block: string;
  epoch: number;
  owner: string;
  superseded: boolean;
}

export async function currentBlock(d: BookingDeps, eventId: string, block: string) {
  const r = await d.ddb.send(
    new QueryCommand({
      TableName: d.table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': eventPk(eventId), ':p': blockPrefix(block) },
      ScanIndexForward: false,
      Limit: 1,
      ConsistentRead: true,
    }),
  );
  const item = r.Items?.[0];
  if (!item) throw new AppError(404, 'BLOCK_NOT_FOUND', `No block ${block} in event ${eventId}`);
  return {
    block,
    epoch: epochOf(item.sk as string),
    owner: item.owner_region as string,
    superseded: item.superseded_by !== undefined,
  } satisfies BlockOwnership;
}

function ownershipCheck(d: BookingDeps, eventId: string, o: BlockOwnership): TxItem {
  return {
    ConditionCheck: {
      TableName: d.table,
      Key: { pk: eventPk(eventId), sk: blockSk(o.block, o.epoch) },
      ConditionExpression: 'owner_region = :me AND attribute_not_exists(superseded_by)',
      ExpressionAttributeValues: { ':me': d.region },
    },
  };
}

/**
 * Time a seat write may take after the fence check (ms). A write is only started if the
 * fence stays valid for at least this long, so it lands before the lease runs out.
 */
export const FENCE_BUDGET_MS = 1_500;

const fenceCache = new Map<string, { validUntil: number; readAt: number }>();

/**
 * Self-fencing (design §5.4): this region may write seats only while its lease is valid,
 * judged on its own clock (exactly what the protocol model checks).
 *
 * Not a ConditionCheck inside the transaction: that put ONE item into every seat
 * transaction in the region, so under load the transactions conflicted with each other
 * and the lease Lambda could no longer renew the fence (Sprint 4 storms, ADR-0011).
 * Reads are eventually consistent: a stale read can only show an OLDER, smaller
 * valid_until, which fences sooner, never later.
 */
export async function assertFence(d: BookingDeps): Promise<void> {
  const key = `${d.table}|${d.region}`;
  const now = d.now();
  const ttl = d.fenceCacheMs ?? 0;
  let f = fenceCache.get(key);
  if (!f || ttl === 0 || now - f.readAt >= ttl || now - f.readAt < 0) {
    const r = await d.ddb.send(
      new GetCommand({ TableName: d.table, Key: { pk: `FENCE#${d.region}`, sk: META } }),
    );
    f = { validUntil: (r.Item?.valid_until as number | undefined) ?? 0, readAt: now };
    if (ttl > 0) fenceCache.set(key, f);
  }
  if (f.validUntil - now < FENCE_BUDGET_MS) {
    fenceCache.delete(key);
    throw fenced();
  }
}

export const fenced = () =>
  new AppError(
    503,
    'REGION_FENCED',
    'This region cannot sell right now (lease not held); retry',
    undefined,
    true,
  );

export type Consistency = 'ESCROW' | 'NAIVE' | 'SINGLE';
/** Event consistency mode: ESCROW (default), NAIVE (baseline B2) or SINGLE (baseline B1). */
const modeCache = new Map<string, { mode: Consistency; at: number }>();
export async function eventConsistency(d: BookingDeps, eventId: string): Promise<Consistency> {
  const hit = modeCache.get(eventId);
  if (hit && d.now() - hit.at < 30_000) return hit.mode;
  const r = await d.ddb.send(
    new GetCommand({ TableName: d.table, Key: { pk: eventPk(eventId), sk: META } }),
  );
  const c = r.Item?.consistency;
  const mode: Consistency = c === 'NAIVE' || c === 'SINGLE' ? c : 'ESCROW';
  modeCache.set(eventId, { mode, at: d.now() });
  return mode;
}
export async function isNaiveEvent(d: BookingDeps, eventId: string): Promise<boolean> {
  return (await eventConsistency(d, eventId)) === 'NAIVE';
}

/** Newest seat record of any epoch (lazy copy-forward after a takeover, design §5.5). */
async function latestSeat(d: BookingDeps, eventId: string, block: string, seat: string) {
  const r = await d.ddb.send(
    new QueryCommand({
      TableName: d.table,
      KeyConditionExpression: 'pk = :pk AND begins_with(sk, :p)',
      ExpressionAttributeValues: { ':pk': seatPk(eventId, block), ':p': seatPrefix(seat) },
      ScanIndexForward: false,
      Limit: 1,
      ConsistentRead: true,
    }),
  );
  const it = r.Items?.[0];
  return it
    ? {
        epoch: epochOf(it.sk as string),
        status: it.status as string,
        heldUntil: it.held_until as number | undefined,
      }
    : undefined;
}

function holdItem(d: BookingDeps, hold: Hold): TxItem {
  return {
    Put: {
      TableName: d.table,
      Item: {
        pk: holdPk(hold.holdId),
        sk: META,
        type: 'HOLD',
        hold_id: hold.holdId,
        event_id: hold.eventId,
        kind: hold.kind,
        seats: hold.seats,
        ga: hold.ga,
        buyer_id: hold.buyerId,
        region: hold.region,
        status: hold.status,
        created_at: hold.createdAt,
        expires_at: hold.expiresAt,
        ttl: Math.floor(hold.expiresAt / 1000) + HOLD_RETENTION_S,
        gsi1pk: holdExpGsiPk(hold.region, minuteBucket(hold.expiresAt)),
        gsi1sk: hold.expiresAt,
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    },
  };
}

function toHold(item: Record<string, unknown>): Hold {
  return {
    holdId: item.hold_id as string,
    eventId: item.event_id as string,
    kind: item.kind as Hold['kind'],
    seats: (item.seats as Hold['seats']) ?? [],
    ...(item.ga ? { ga: item.ga as NonNullable<Hold['ga']> } : {}),
    buyerId: item.buyer_id as string,
    region: item.region as string,
    status: item.status as HoldStatus,
    createdAt: item.created_at as number,
    expiresAt: item.expires_at as number,
    ...(item.released_reason ? { releasedReason: item.released_reason as ReleaseReason } : {}),
    ...(item.released_at ? { releasedAt: item.released_at as number } : {}),
    ...(item.order_id ? { orderId: item.order_id as string } : {}),
  };
}

export async function getHold(d: BookingDeps, holdId: string): Promise<Hold | undefined> {
  const r = await d.ddb.send(
    new GetCommand({
      TableName: d.table,
      Key: { pk: holdPk(holdId), sk: META },
      ConsistentRead: true,
    }),
  );
  return r.Item ? toHold(r.Item) : undefined;
}

/**
 * A retry that lost the race to its own earlier attempt gets the hold that attempt
 * made, but only if it really is the same request (same buyer, event and seats /
 * quantity). Anything else reusing the id is a conflict, never a silent success.
 */
async function existingSameHold(
  d: BookingDeps,
  holdId: string,
  expect: { buyerId: string; eventId: string; seats?: SeatRef[]; quantity?: number },
): Promise<Hold> {
  const h = await getHold(d, holdId);
  const seatKey = (xs: SeatRef[]) =>
    xs
      .map((x) => `${x.block}/${x.seat}`)
      .sort()
      .join(',');
  const same =
    h !== undefined &&
    h.buyerId === expect.buyerId &&
    h.eventId === expect.eventId &&
    (expect.seats === undefined || seatKey(h.seats) === seatKey(expect.seats)) &&
    (expect.quantity === undefined || h.ga?.quantity === expect.quantity);
  if (same) return h;
  throw new AppError(409, 'HOLD_ID_CONFLICT', 'A different hold already uses this id');
}

/** One successful hold per admission: the nonce record names the hold that used it. */
function nonceItem(d: BookingDeps, nonce: string, hold: Hold): TxItem {
  return {
    Put: {
      TableName: d.table,
      Item: {
        pk: `NONCE#${nonce}`,
        sk: META,
        type: 'NONCE',
        hold_id: hold.holdId,
        ttl: Math.floor(hold.expiresAt / 1000) + 86_400,
      },
      ConditionExpression: 'attribute_not_exists(pk) OR hold_id = :h',
      ExpressionAttributeValues: { ':h': hold.holdId },
    },
  };
}

const admissionUsed = () =>
  new AppError(
    409,
    'ADMISSION_ALREADY_USED',
    'This admission already holds seats; rejoin the queue for more',
  );

// ---------------------------------------------------------------------------
// Assigned seating
// ---------------------------------------------------------------------------

export interface SeatHoldRequest {
  holdId: string;
  eventId: string;
  buyerId: string;
  seats: SeatRef[];
  /** Single-use admission nonce (Sprint 3): consumed atomically by a successful hold. */
  admissionNonce?: string;
}

export async function createSeatHold(d: BookingDeps, req: SeatHoldRequest): Promise<Hold> {
  if (req.seats.length === 0 || req.seats.length > MAX_SEATS_PER_HOLD) {
    throw new AppError(400, 'BAD_SEAT_COUNT', `Hold 1-${MAX_SEATS_PER_HOLD} seats`);
  }
  const uniq = new Set(req.seats.map((s) => `${s.block}/${s.seat}`));
  if (uniq.size !== req.seats.length)
    throw new AppError(400, 'DUPLICATE_SEAT', 'Seat listed twice');

  const naive = await isNaiveEvent(d, req.eventId);
  const blocks = [...new Set(req.seats.map((s) => s.block))];
  const owners = naive
    ? blocks.map((block) => ({ block, epoch: 1, owner: d.region, superseded: false }))
    : await Promise.all(blocks.map((b) => currentBlock(d, req.eventId, b)));
  const notMine = owners.filter((o) => o.owner !== d.region || o.superseded);
  if (notMine.length > 0) {
    // The API forwards this request to the owner region (design §5.2).
    // retryable: never stored as a final idempotent answer (the API forwards and retries).
    throw new AppError(
      409,
      'NOT_OWNER',
      'Some seats are owned by another region',
      {
        blocks: notMine.map((o) => ({ block: o.block, owner: o.owner })),
        owners: [...new Set(notMine.map((o) => o.owner))],
      },
      true,
    );
  }
  const epochByBlock = new Map(owners.map((o) => [o.block, o.epoch]));

  const now = d.now();
  const hold: Hold = {
    holdId: req.holdId,
    eventId: req.eventId,
    kind: 'SEATED',
    seats: req.seats.map((s) => ({ ...s, epoch: epochByBlock.get(s.block)! })),
    buyerId: req.buyerId,
    region: d.region,
    status: 'HELD',
    createdAt: now,
    expiresAt: now + d.holdTtlMs,
  };

  const useFence = d.fencing === true && !naive;
  if (useFence) await assertFence(d);

  // Cheap pre-check (eventually consistent read, 0.5 RCU) so a buyer picking a seat that
  // is already taken costs no transaction. A transaction cancelled on a failed condition
  // still bills ~2 WCU per item (plus replication); in the Sprint 4 storms ~35k such
  // attempts per sale pushed the table into throttling. The transaction below still
  // decides: a stale "AVAILABLE" just fails there as before.
  const epoch1 = hold.seats.filter((s) => s.epoch === 1);
  const seen = await Promise.all(
    epoch1.map((s) =>
      d.ddb.send(
        new GetCommand({
          TableName: d.table,
          Key: { pk: seatPk(req.eventId, s.block), sk: seatSk(s.seat, 1) },
          ProjectionExpression: '#st',
          ExpressionAttributeNames: { '#st': 'status' },
        }),
      ),
    ),
  );
  const takenNow = epoch1.filter((_, i) => seen[i]!.Item?.status !== 'AVAILABLE');
  if (takenNow.length > 0) {
    // A retry of a hold that already succeeded sees its own seats taken: answer as before.
    if (await getHold(d, hold.holdId)) {
      return existingSameHold(d, hold.holdId, {
        buyerId: req.buyerId,
        eventId: req.eventId,
        seats: req.seats,
      });
    }
    throw new AppError(409, 'SEAT_UNAVAILABLE', 'Some seats are not available', {
      seats: takenNow.map(({ block, seat }) => ({ block, seat })),
    });
  }

  // Seat writes. Epoch 1 records exist from event creation; after a takeover the first
  // write at the new epoch copies the newest older state forward (expired holds = free).
  const seatWrites: TxItem[] = [];
  for (const s of hold.seats) {
    const key = { pk: seatPk(req.eventId, s.block), sk: seatSk(s.seat, s.epoch) };
    const values = { ':held': 'HELD', ':h': hold.holdId, ':exp': hold.expiresAt };
    if (s.epoch === 1) {
      seatWrites.push({
        Update: {
          TableName: d.table,
          Key: key,
          UpdateExpression: 'SET #st = :held, hold_id = :h, held_until = :exp',
          ConditionExpression: 'attribute_exists(pk) AND #st = :avail',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ...values, ':avail': 'AVAILABLE' },
        },
      });
      continue;
    }
    const latest = await latestSeat(d, req.eventId, s.block, s.seat);
    if (latest && latest.epoch === s.epoch) {
      seatWrites.push({
        Update: {
          TableName: d.table,
          Key: key,
          UpdateExpression: 'SET #st = :held, hold_id = :h, held_until = :exp',
          ConditionExpression: '#st = :avail',
          ExpressionAttributeNames: { '#st': 'status' },
          ExpressionAttributeValues: { ...values, ':avail': 'AVAILABLE' },
        },
      });
    } else {
      const free =
        !latest ||
        latest.status === 'AVAILABLE' ||
        (latest.status === 'HELD' && (latest.heldUntil ?? 0) < now);
      if (!free) {
        throw new AppError(409, 'SEAT_UNAVAILABLE', 'Some seats are not available', {
          seats: [{ block: s.block, seat: s.seat }],
        });
      }
      seatWrites.push({
        Put: {
          TableName: d.table,
          Item: {
            ...key,
            type: 'SEAT',
            status: 'HELD',
            hold_id: hold.holdId,
            held_until: hold.expiresAt,
            written_at: now,
            copied_from_epoch: latest?.epoch,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      });
    }
  }

  const items: TxItem[] = [
    ...(naive ? [] : owners.map((o) => ownershipCheck(d, req.eventId, o))),
    ...seatWrites,
    holdItem(d, hold),
    ...(req.admissionNonce ? [nonceItem(d, req.admissionNonce, hold)] : []),
  ];

  try {
    await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
    return hold;
  } catch (err) {
    const reasons = cancellationReasons(err);
    if (!reasons) throw err;
    const nOwn = naive ? 0 : owners.length;
    const holdIdx = nOwn + hold.seats.length;
    if (reasons[holdIdx] === 'ConditionalCheckFailed') {
      return existingSameHold(d, hold.holdId, {
        buyerId: req.buyerId,
        eventId: req.eventId,
        seats: req.seats,
      });
    }
    if (req.admissionNonce && reasons[holdIdx + 1] === 'ConditionalCheckFailed') {
      throw admissionUsed();
    }
    if (reasons.slice(0, nOwn).includes('ConditionalCheckFailed')) {
      throw new AppError(409, 'NOT_OWNER', 'Block ownership changed; retry', undefined, true);
    }
    const taken = hold.seats.filter((_, i) => reasons[nOwn + i] === 'ConditionalCheckFailed');
    if (taken.length > 0) {
      throw new AppError(409, 'SEAT_UNAVAILABLE', 'Some seats are not available', {
        seats: taken.map(({ block, seat }) => ({ block, seat })),
      });
    }
    throw new AppError(409, 'CONFLICT', 'Concurrent update; retry', { reasons }, true);
  }
}

// ---------------------------------------------------------------------------
// General admission (sharded counters)
// ---------------------------------------------------------------------------

export interface GaHoldRequest {
  holdId: string;
  eventId: string;
  buyerId: string;
  quantity: number;
  admissionNonce?: string;
}

interface Shard {
  shard: number;
  epoch: number;
  owner: string;
  remaining: number;
  superseded: boolean;
}

async function currentShards(d: BookingDeps, eventId: string): Promise<Shard[]> {
  const latest = new Map<number, Shard>();
  let start: Record<string, unknown> | undefined;
  do {
    const r = await d.ddb.send(
      new QueryCommand({
        TableName: d.table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': gaPk(eventId) },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    for (const it of r.Items ?? []) {
      const s: Shard = {
        shard: shardOf(it.sk as string),
        epoch: epochOf(it.sk as string),
        owner: it.owner_region as string,
        remaining: it.remaining as number,
        superseded: it.superseded_by !== undefined,
      };
      const prev = latest.get(s.shard);
      if (!prev || prev.epoch < s.epoch) latest.set(s.shard, s);
    }
    start = r.LastEvaluatedKey;
  } while (start);
  return [...latest.values()];
}

export async function createGaHold(d: BookingDeps, req: GaHoldRequest): Promise<Hold> {
  if (!Number.isInteger(req.quantity) || req.quantity < 1 || req.quantity > MAX_SEATS_PER_HOLD) {
    throw new AppError(400, 'BAD_QUANTITY', `Quantity must be 1-${MAX_SEATS_PER_HOLD}`);
  }
  const shards = await currentShards(d, req.eventId);
  if (shards.length === 0) throw new AppError(404, 'NOT_GA_EVENT', 'Event has no GA capacity');
  const mine = shards.filter((s) => s.owner === d.region && !s.superseded);
  const candidates = mine.filter((s) => s.remaining >= req.quantity);
  const rnd = d.random ?? Math.random;
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
  }

  for (const s of candidates.slice(0, 3)) {
    const now = d.now();
    const hold: Hold = {
      holdId: req.holdId,
      eventId: req.eventId,
      kind: 'GA',
      seats: [],
      ga: { shard: s.shard, epoch: s.epoch, quantity: req.quantity },
      buyerId: req.buyerId,
      region: d.region,
      status: 'HELD',
      createdAt: now,
      expiresAt: now + d.holdTtlMs,
    };
    const items: TxItem[] = [
      {
        Update: {
          TableName: d.table,
          Key: { pk: gaPk(req.eventId), sk: gaShardSk(s.shard, s.epoch) },
          UpdateExpression: 'SET remaining = remaining - :q',
          ConditionExpression:
            'owner_region = :me AND attribute_not_exists(superseded_by) AND remaining >= :q',
          ExpressionAttributeValues: { ':q': req.quantity, ':me': d.region },
        },
      },
      holdItem(d, hold),
      ...(req.admissionNonce ? [nonceItem(d, req.admissionNonce, hold)] : []),
    ];
    if (d.fencing) await assertFence(d);
    try {
      await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
      return hold;
    } catch (err) {
      const reasons = cancellationReasons(err);
      if (!reasons) throw err;
      if (reasons[1] === 'ConditionalCheckFailed') {
        return existingSameHold(d, hold.holdId, {
          buyerId: req.buyerId,
          eventId: req.eventId,
          quantity: req.quantity,
        });
      }
      if (req.admissionNonce && reasons[2] === 'ConditionalCheckFailed') throw admissionUsed();
      // Shard emptied or contended: try the next one.
    }
  }

  const totalMine = mine.reduce((n, s) => n + s.remaining, 0);
  if (totalMine < req.quantity) {
    // The API forwards to the other region before telling the buyer it's sold out (G9).
    throw new AppError(
      409,
      'SOLD_OUT',
      'Not enough capacity left in this region',
      { region: d.region },
      d.fencing === true,
    );
  }
  throw new AppError(409, 'CONFLICT', 'High contention; retry', undefined, true);
}

// ---------------------------------------------------------------------------
// Release (buyer cancel or expiry)
// ---------------------------------------------------------------------------

/** `changed` is true only if this call performed the release. */
export type ReleaseResult = Hold & { changed: boolean };

export interface ReleaseOptions {
  /** If set, the caller must be the hold's buyer. */
  buyerId?: string;
  /** Sweeper mode: do nothing unless the hold has actually expired. */
  onlyIfExpired?: boolean;
}

export async function releaseHold(
  d: BookingDeps,
  holdId: string,
  reason: ReleaseReason,
  opts: ReleaseOptions = {},
): Promise<ReleaseResult> {
  const hold = await getHold(d, holdId);
  if (!hold) throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
  if (opts.buyerId !== undefined && hold.buyerId !== opts.buyerId) {
    throw new AppError(404, 'HOLD_NOT_FOUND', 'No such hold');
  }
  if (hold.status !== 'HELD') return { ...hold, changed: false };
  const now = d.now();
  if (opts.onlyIfExpired && hold.expiresAt > now) return { ...hold, changed: false };
  if (d.beforeRelease && !(await d.beforeRelease(hold))) {
    const cur = await getHold(d, holdId);
    return { ...(cur ?? hold), changed: false };
  }

  // Escrow: never write a seat record from an older epoch (another region may own the
  // block now). Such a seat is already free at the new epoch once the hold has expired.
  const naive = await isNaiveEvent(d, hold.eventId);
  const useFence = d.fencing === true && !naive;
  let seatsToFree = hold.seats;
  if (useFence && hold.seats.length > 0) {
    const blocks = [...new Set(hold.seats.map((s) => s.block))];
    const cur = new Map(
      (await Promise.all(blocks.map((b) => currentBlock(d, hold.eventId, b)))).map((o) => [
        o.block,
        o,
      ]),
    );
    seatsToFree = hold.seats.filter((s) => {
      const o = cur.get(s.block)!;
      return o.epoch === s.epoch && o.owner === d.region && !o.superseded;
    });
  }

  const items: TxItem[] = [
    {
      Update: {
        TableName: d.table,
        Key: { pk: holdPk(holdId), sk: META },
        UpdateExpression:
          'SET #st = :rel, released_reason = :r, released_at = :now REMOVE gsi1pk, gsi1sk',
        ConditionExpression: '#st = :held',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':rel': 'RELEASED',
          ':held': 'HELD',
          ':r': reason,
          ':now': now,
        },
      },
    },
    ...seatsToFree.map((s): TxItem => ({
      Update: {
        TableName: d.table,
        Key: { pk: seatPk(hold.eventId, s.block), sk: seatSk(s.seat, s.epoch) },
        UpdateExpression: 'SET #st = :avail REMOVE hold_id, held_until',
        ConditionExpression: '#st = :held AND hold_id = :h',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: { ':avail': 'AVAILABLE', ':held': 'HELD', ':h': holdId },
      },
    })),
    ...(hold.ga
      ? [
          {
            Update: {
              TableName: d.table,
              Key: { pk: gaPk(hold.eventId), sk: gaShardSk(hold.ga.shard, hold.ga.epoch) },
              UpdateExpression: 'SET remaining = remaining + :q',
              // OPEN (design §5.10 #3): stock returned to a superseded shard after a takeover.
              ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(superseded_by)',
              ExpressionAttributeValues: { ':q': hold.ga.quantity },
            },
          } satisfies TxItem,
        ]
      : []),
  ];
  if (useFence) await assertFence(d);

  try {
    await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (err) {
    const reasons = cancellationReasons(err);
    if (!reasons) throw err;
    const again = await getHold(d, holdId);
    if (again && again.status !== 'HELD') return { ...again, changed: false }; // someone else got there first
    throw new AppError(409, 'CONFLICT', 'Could not release hold; retry', { reasons }, true);
  }
  return { ...hold, status: 'RELEASED', releasedReason: reason, releasedAt: now, changed: true };
}
