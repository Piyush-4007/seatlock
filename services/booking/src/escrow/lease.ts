/**
 * Leases, self-fencing and takeover (docs/design.md §5.4–5.5, ADR-0010).
 *
 * The witness is a single-region table in a third region. Each selling region's
 * *slot* (its share of the seats) has one lease item there:
 *     LEASE#<slot> = { holder, epoch, rvn }
 *
 * - Renew: the holder bumps `rvn` with a conditional write (holder = me AND epoch = mine).
 *   On success it publishes FENCE#<me>.valid_until = sendTime + L - safety in its OWN
 *   regional table. Every seat write in that region first checks it on its own clock
 *   (holds.ts assertFence, ADR-0011), so a region that can't reach the witness stops
 *   writing seats by itself (self-fencing), even if it is alive and serving traffic.
 * - Watch: the peer region remembers the last `rvn` it saw and *when* (its own clock).
 *   If `rvn` hasn't changed for L + margin, it takes the slot over with a compare-and-set
 *   on that exact `rvn` (holder := me, epoch + 1). Only elapsed time on one clock is
 *   compared, so absolute clock skew between regions doesn't matter.
 * - Takeover then writes new block-ownership items at epoch n+1 for the lost slot's
 *   blocks (design §5.5); seat state is copied forward lazily on first write.
 * - Hand-back to a recovered region: escrow/handback.ts (two phases, ADR-0012).
 *
 * A partition between the two regions: both still reach the witness, so both keep
 * their own leases and nobody takes over. Witness unreachable: both self-fence
 * (safety over availability).
 */
import { randomUUID } from 'node:crypto';
import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { META, blockPrefix, blockSk, epochOf, eventPk } from '@seatlock/shared/keys';

export const LEASE_MS = 15_000;
/** Subtracted from the local validity window (send latency, same-region clock error). */
export const SAFETY_MS = 2_000;
/** Extra wait before taking over: covers witness read latency and clock-rate drift. */
export const TAKEOVER_MARGIN_MS = 5_000;
export const RENEW_EVERY_MS = 4_000;
/**
 * Silence only counts while I am actually watching. If my own watch had a gap longer
 * than this (no armed sale, my loop was down), the next observation starts a fresh
 * episode. Larger than the gap between two lease-loop invocations (~5-10 s).
 */
export const WATCH_GAP_MS = 30_000;
/**
 * A fresh episode gives the peer one lease-loop schedule period (1 min) plus slack to
 * start renewing before its silence counts: at the start of a sale both loops wake up
 * at different moments within the minute (ADR-0013).
 */
export const PEER_START_GRACE_MS = 65_000;

/**
 * Serving-health gate (ADR-0014). The lease loop is a separate function from the API, so
 * "my lease loop is alive" is not "I can sell". Before renewing, the loop probes its own
 * region's public /health (API Gateway -> API Lambda -> DynamoDB). After this many failed
 * probes IN A ROW it stops renewing: the fence lapses and the peer takes over, instead of
 * a region with a dead API holding its seats hostage. One flaky probe is tolerated (the
 * fence stays valid L - safety = 13 s after the last renewal; probes run every 4 s).
 */
export const SELF_PROBE_FAILURES_TO_STOP = 2;

/**
 * A probe passed if OUR handler answered for OUR region (200, or 503 while fenced), or the
 * stage throttled it (429: alive but busy; the peer has the same limits, so a takeover
 * wouldn't help).
 */
export function probeOk(status: number, body: unknown, region: string): boolean {
  if (status === 429) return true;
  if (status !== 200 && status !== 503) return false;
  return (body as { region?: unknown } | null)?.region === region;
}

/** Track consecutive probe failures; renew (and watch the peer) only while serving. */
export function selfProbeGate(failuresInARow: number, ok: boolean) {
  const failures = ok ? 0 : failuresInARow + 1;
  return { failures, serve: failures < SELF_PROBE_FAILURES_TO_STOP };
}

export interface LeaseDeps {
  /** Regional table (this region's replica). */
  ddb: Doc;
  table: string;
  /** Witness table client (third region). */
  witness: Doc;
  witnessTable: string;
  region: string;
  peerRegion: string;
  now: () => number;
}

export const fenceKey = (region: string) => ({ pk: `FENCE#${region}`, sk: META });
const leaseKey = (slot: string) => ({ pk: `LEASE#${slot}` });
const watchKey = (slot: string) => ({ pk: `WATCH#${slot}`, sk: META });
export const ARMED_PK = 'ARMED';

export type RenewResult =
  | { ok: true; epoch: number; validUntil: number }
  | { ok: false; reason: 'TAKEN_OVER' | 'WITNESS_ERROR'; holder?: string };

/** Renew (or first-create) my own slot's lease at the witness and publish my fence. */
export async function renewOwnLease(d: LeaseDeps): Promise<RenewResult> {
  const sentAt = d.now();
  const rvn = randomUUID();
  let epoch: number;
  try {
    const cur = await d.witness.send(
      new GetCommand({ TableName: d.witnessTable, Key: leaseKey(d.region), ConsistentRead: true }),
    );
    if (!cur.Item) {
      await d.witness.send(
        new PutCommand({
          TableName: d.witnessTable,
          Item: { ...leaseKey(d.region), holder: d.region, epoch: 1, rvn, renewed_at: sentAt },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      epoch = 1;
    } else {
      if (cur.Item.holder !== d.region) return fenceTakenOver(d, cur.Item.holder as string);
      epoch = cur.Item.epoch as number;
      await d.witness.send(
        new UpdateCommand({
          TableName: d.witnessTable,
          Key: leaseKey(d.region),
          UpdateExpression: 'SET rvn = :rvn, renewed_at = :t',
          ConditionExpression: 'holder = :me AND epoch = :e',
          ExpressionAttributeValues: { ':rvn': rvn, ':t': sentAt, ':me': d.region, ':e': epoch },
        }),
      );
    }
  } catch (err) {
    if (isConditionalCheckFailed(err)) {
      const now = await d.witness.send(
        new GetCommand({
          TableName: d.witnessTable,
          Key: leaseKey(d.region),
          ConsistentRead: true,
        }),
      );
      return fenceTakenOver(d, (now.Item?.holder as string | undefined) ?? 'unknown');
    }
    // Can't reach the witness: do NOT extend the fence. It lapses on its own.
    console.error(JSON.stringify({ msg: 'lease renew failed', err: String(err) }));
    return { ok: false, reason: 'WITNESS_ERROR' };
  }
  const validUntil = sentAt + LEASE_MS - SAFETY_MS;
  await d.ddb.send(
    new PutCommand({
      TableName: d.table,
      Item: {
        ...fenceKey(d.region),
        type: 'FENCE',
        status: 'ACTIVE',
        valid_until: validUntil,
        lease_epoch: epoch,
        renewed_at: sentAt,
      },
    }),
  );
  return { ok: true, epoch, validUntil };
}

async function fenceTakenOver(d: LeaseDeps, holder: string): Promise<RenewResult> {
  await d.ddb.send(
    new PutCommand({
      TableName: d.table,
      Item: {
        ...fenceKey(d.region),
        type: 'FENCE',
        status: 'TAKEN_OVER',
        valid_until: 0,
        taken_by: holder,
        at: d.now(),
      },
    }),
  );
  return { ok: false, reason: 'TAKEN_OVER', holder };
}

export type WatchResult =
  { action: 'NONE'; reason: string } | { action: 'TOOK_OVER'; epoch: number; blocks: number };

/**
 * Watch the peer's slot; take it over if its lease stopped moving for L + margin of
 * CONTINUOUS watching. The observation (rvn, when-first-seen and last-checked on MY
 * clock) is persisted so it survives across Lambda invocations. Both extra rules only
 * ever make first_seen later, so they only delay takeovers (ADR-0013).
 */
export async function watchPeer(d: LeaseDeps): Promise<WatchResult> {
  const slot = d.peerRegion;
  const lease = await d.witness.send(
    new GetCommand({ TableName: d.witnessTable, Key: leaseKey(slot), ConsistentRead: true }),
  );
  if (!lease.Item) return { action: 'NONE', reason: 'peer never leased' };
  if (lease.Item.holder === d.region) return { action: 'NONE', reason: 'already ours' };
  const rvn = lease.Item.rvn as string;
  const now = d.now();
  const seen = await d.ddb.send(
    new GetCommand({ TableName: d.table, Key: watchKey(slot), ConsistentRead: true }),
  );
  const watch = (firstSeen: number) =>
    d.ddb.send(
      new PutCommand({
        TableName: d.table,
        Item: { ...watchKey(slot), type: 'WATCH', rvn, first_seen: firstSeen, last_checked: now },
      }),
    );
  // A fresh episode: never watched, or my own watch had a gap (e.g. the observation is
  // left over from the previous sale, hours old). Sprint 5 drill: without this, the first
  // check of a new sale took over a perfectly healthy peer.
  const lastChecked = (seen.Item?.last_checked ?? seen.Item?.first_seen) as number | undefined;
  if (!seen.Item || lastChecked === undefined || now - lastChecked > WATCH_GAP_MS) {
    await watch(now + PEER_START_GRACE_MS);
    return { action: 'NONE', reason: 'fresh watch' };
  }
  if (seen.Item.rvn !== rvn) {
    await watch(now);
    return { action: 'NONE', reason: 'lease moving' };
  }
  const firstSeen = seen.Item.first_seen as number;
  const stale = now - firstSeen;
  if (stale < LEASE_MS + TAKEOVER_MARGIN_MS) {
    await watch(firstSeen);
    return { action: 'NONE', reason: `stale ${stale} ms` };
  }

  const newEpoch = (lease.Item.epoch as number) + 1;
  try {
    await d.witness.send(
      new UpdateCommand({
        TableName: d.witnessTable,
        Key: leaseKey(slot),
        UpdateExpression:
          'SET holder = :me, epoch = :ne, rvn = :nr, taken_at = :t, taken_from = :from',
        ConditionExpression: 'rvn = :seen AND holder = :from',
        ExpressionAttributeValues: {
          ':me': d.region,
          ':ne': newEpoch,
          ':nr': randomUUID(),
          ':t': now,
          ':seen': rvn,
          ':from': lease.Item.holder,
        },
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err))
      return { action: 'NONE', reason: 'peer renewed at the last moment' };
    throw err;
  }
  const blocks = await adoptSlotBlocks(d, slot, newEpoch);
  console.log(
    JSON.stringify({
      msg: 'TAKEOVER',
      slot,
      by: d.region,
      epoch: newEpoch,
      blocks,
      staleMs: stale,
    }),
  );
  return { action: 'TOOK_OVER', epoch: newEpoch, blocks };
}

/** Do I currently hold this slot at the witness? (Survivor acting for a dead peer.) */
export async function holdsSlot(
  d: Pick<LeaseDeps, 'witness' | 'witnessTable' | 'region'>,
  slot: string,
): Promise<boolean> {
  const r = await d.witness.send(
    new GetCommand({ TableName: d.witnessTable, Key: leaseKey(slot), ConsistentRead: true }),
  );
  return r.Item?.holder === d.region;
}

/** Events whose sale window is still armed (expired ARMED items are ignored). */
export async function activeArmedEvents(
  d: Pick<LeaseDeps, 'ddb' | 'table' | 'now'>,
): Promise<string[]> {
  const out: string[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const r = await d.ddb.send(
      new QueryCommand({
        TableName: d.table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': ARMED_PK },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    const now = d.now();
    for (const it of r.Items ?? [])
      if ((it.armed_until as number) > now) out.push(it.event_id as string);
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

export interface BlockHead {
  epoch: number;
  owner: string;
  reason?: string;
  slotEpoch?: number;
}

/** Per block of an event: its epoch-1 owner (home) and newest ownership item (head). */
export async function blockHeads(
  d: Pick<LeaseDeps, 'ddb' | 'table'>,
  eventId: string,
): Promise<Map<string, { home?: string; head: BlockHead }>> {
  const out = new Map<string, { home?: string; head: BlockHead }>();
  let start: Record<string, unknown> | undefined;
  do {
    const r = await d.ddb.send(
      new QueryCommand({
        TableName: d.table,
        KeyConditionExpression: 'pk = :pk AND begins_with(sk, :b)',
        ExpressionAttributeValues: { ':pk': eventPk(eventId), ':b': 'BLOCK#' },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    for (const it of r.Items ?? []) {
      const block = /^BLOCK#([^#]+)#E#/.exec(it.sk as string)![1]!;
      const e = epochOf(it.sk as string);
      const cur = out.get(block) ?? { head: { epoch: 0, owner: '' } };
      if (e === 1) cur.home = it.owner_region as string;
      if (e > cur.head.epoch)
        cur.head = {
          epoch: e,
          owner: it.owner_region as string,
          ...(typeof it.reason === 'string' ? { reason: it.reason } : {}),
          ...(typeof it.slot_epoch === 'number' ? { slotEpoch: it.slot_epoch } : {}),
        };
      out.set(block, cur);
    }
    start = r.LastEvaluatedKey;
  } while (start);
  return out;
}

/**
 * Move one block's ownership to `owner` at epoch n+1 (n superseded). Returns false if
 * someone else already wrote epoch n+1 (a concurrent adoption or hand-back): the caller
 * re-reads and decides again. Never throws for that race.
 */
export async function moveBlock(
  d: Pick<LeaseDeps, 'ddb' | 'table' | 'now'>,
  eventId: string,
  block: string,
  fromEpoch: number,
  item: Record<string, unknown>,
): Promise<boolean> {
  try {
    await d.ddb.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: d.table,
              Item: {
                pk: eventPk(eventId),
                sk: blockSk(block, fromEpoch + 1),
                type: 'BLOCK',
                created_at: d.now(),
                ...item,
              },
              ConditionExpression: 'attribute_not_exists(pk)',
            },
          },
          {
            Update: {
              TableName: d.table,
              Key: { pk: eventPk(eventId), sk: blockSk(block, fromEpoch) },
              UpdateExpression: 'SET superseded_by = :n',
              ExpressionAttributeValues: { ':n': fromEpoch + 1 },
            },
          },
        ],
      }),
    );
    return true;
  } catch (err) {
    if (String((err as { name?: string }).name).includes('TransactionCanceled')) return false;
    throw err;
  }
}

/** Run `f` over `xs` with at most `n` in flight. */
export async function inParallel<T>(xs: T[], n: number, f: (x: T) => Promise<void>) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, xs.length) }, async () => {
      while (i < xs.length) await f(xs[i++]!);
    }),
  );
}

/**
 * After winning a slot at `slotEpoch`: for every ACTIVE armed event, every block whose
 * newest ownership item names the lost region gets a new ownership item at epoch n+1
 * owned by me. Idempotent; writes in parallel so it takes seconds, not a minute (it runs
 * inside the lease loop, and a slow adoption would starve my OWN renewals: Sprint 5 drill).
 *
 * A block HANDED BACK during this same takeover (its head is a HANDBACK item stamped with
 * slot epoch >= mine) is not re-taken: adoption still running when the operator starts
 * the hand-back must not undo it. A hand-back from an earlier takeover is adopted as usual.
 */
export async function adoptSlotBlocks(
  d: LeaseDeps,
  lostRegion: string,
  slotEpoch = Number.MAX_SAFE_INTEGER,
): Promise<number> {
  let adopted = 0;
  const todo: { eventId: string; block: string; epoch: number }[] = [];
  for (const eventId of await activeArmedEvents(d))
    for (const [block, b] of await blockHeads(d, eventId)) {
      if (b.head.owner !== lostRegion) continue;
      if (b.head.reason === 'HANDBACK' && (b.head.slotEpoch ?? 0) >= slotEpoch) continue;
      todo.push({ eventId, block, epoch: b.head.epoch });
    }
  await inParallel(todo, 16, async (t) => {
    if (
      await moveBlock(d, t.eventId, t.block, t.epoch, {
        owner_region: d.region,
        reason: 'TAKEOVER',
        from_region: lostRegion,
        slot_epoch: slotEpoch === Number.MAX_SAFE_INTEGER ? undefined : slotEpoch,
      })
    )
      adopted++;
  });
  return adopted;
}

/** Arm the lease machinery for an event's sale window (written by create-event). */
export async function armEvent(
  ddb: Doc,
  table: string,
  eventId: string,
  armedUntil: number,
): Promise<void> {
  await ddb.send(
    new PutCommand({
      TableName: table,
      Item: {
        pk: ARMED_PK,
        sk: `EVENT#${eventId}`,
        type: 'ARMED',
        event_id: eventId,
        armed_until: armedUntil,
      },
    }),
  );
}

export async function isArmed(ddb: Doc, table: string, now: number): Promise<boolean> {
  const r = await ddb.send(
    new QueryCommand({
      TableName: table,
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': ARMED_PK },
    }),
  );
  return (r.Items ?? []).some((it) => (it.armed_until as number) > now);
}

export async function fenceStatus(ddb: Doc, table: string, region: string) {
  const r = await ddb.send(new GetCommand({ TableName: table, Key: fenceKey(region) }));
  return {
    status: (r.Item?.status as string | undefined) ?? 'NONE',
    validUntil: (r.Item?.valid_until as number | undefined) ?? 0,
  };
}

export { blockPrefix };
