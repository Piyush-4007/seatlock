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

async function currentBlock(d: BookingDeps, eventId: string, block: string) {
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

  const blocks = [...new Set(req.seats.map((s) => s.block))];
  const owners = await Promise.all(blocks.map((b) => currentBlock(d, req.eventId, b)));
  const notMine = owners.filter((o) => o.owner !== d.region || o.superseded);
  if (notMine.length > 0) {
    // Sprint 4 forwards these to the owner region instead (design §5.2).
    throw new AppError(409, 'NOT_OWNER', 'Some seats are owned by another region', {
      blocks: notMine.map((o) => ({ block: o.block, owner: o.owner })),
    });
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

  const items: TxItem[] = [
    ...owners.map((o) => ownershipCheck(d, req.eventId, o)),
    ...hold.seats.map((s): TxItem => ({
      Update: {
        TableName: d.table,
        Key: { pk: seatPk(req.eventId, s.block), sk: seatSk(s.seat, s.epoch) },
        UpdateExpression: 'SET #st = :held, hold_id = :h, held_until = :exp',
        ConditionExpression: 'attribute_exists(pk) AND #st = :avail',
        ExpressionAttributeNames: { '#st': 'status' },
        ExpressionAttributeValues: {
          ':held': 'HELD',
          ':avail': 'AVAILABLE',
          ':h': hold.holdId,
          ':exp': hold.expiresAt,
        },
      },
    })),
    holdItem(d, hold),
    ...(req.admissionNonce ? [nonceItem(d, req.admissionNonce, hold)] : []),
  ];

  try {
    await d.ddb.send(new TransactWriteCommand({ TransactItems: items }));
    return hold;
  } catch (err) {
    const reasons = cancellationReasons(err);
    if (!reasons) throw err;
    const nOwn = owners.length;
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
    // Sprint 4: forward to / rebalance from the other region before saying sold out (G9).
    throw new AppError(409, 'SOLD_OUT', 'Not enough capacity left in this region');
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
    ...hold.seats.map((s): TxItem => ({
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
