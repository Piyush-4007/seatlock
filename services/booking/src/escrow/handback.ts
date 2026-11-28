/**
 * Hand-back (Sprint 5): after a takeover, the region holding its peer's slot returns it
 * once the peer is healthy again. Operator-triggered (scripts/hand-back.ts), idempotent,
 * and run repeatedly until it reports DONE.
 *
 * Two phases, exactly as model-checked (test/escrow.model.test.ts, `handBack`):
 * 1. RETURN BLOCKS: every block whose home (epoch-1 owner) is the peer and that I own now
 *    gets a new ownership item at epoch n+1 owned by the peer; epoch n is superseded.
 *    From then on I can't write those seats (my writes check ownership in my own table).
 * 2. RELEASE SLOT: only when the PEER's replica holds every ownership and seat item I
 *    have for those blocks (replication drained), AND every seat SOLD in my own blocks
 *    (ADR-0016), compare-and-set the witness slot back to the peer (epoch + 1). The peer's
 *    lease loop then renews and it sells again.
 *
 * The model rejected two simpler versions: one step (the peer sold seats again before
 * it had seen my sales) and waiting for the ownership items only (a seat write still in
 * flight, ~1 in 20-90k runs). See ADR-0012.
 */
import { randomUUID } from 'node:crypto';
import { GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { eventPk, seatPk } from '@seatlock/shared/keys';
import { activeArmedEvents, blockHeads, inParallel, moveBlock, type LeaseDeps } from './lease.js';

export interface HandBackDeps extends LeaseDeps {
  /** The home region's replica of the same table (read only). */
  peerDdb: Doc;
  /** Table name in the home region (same as `table` in production; tests may differ). */
  peerTable?: string;
  /** Wait between my snapshot and the peer read for my own blocks (default 2 s). */
  drainDelayMs?: number;
}

export type HandBackResult =
  | { phase: 'NOT_HOLDER'; holder: string | undefined }
  | { phase: 'RETURNED_BLOCKS'; blocks: number }
  | { phase: 'WAITING_FOR_REPLICATION'; pending: number; example: string }
  | { phase: 'DONE'; epoch: number; blocks: number };

type Item = Record<string, unknown>;

async function queryAll(ddb: Doc, table: string, pk: string, skPrefix?: string): Promise<Item[]> {
  const out: Item[] = [];
  let start: Item | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: table,
        KeyConditionExpression: skPrefix ? 'pk = :pk AND begins_with(sk, :p)' : 'pk = :pk',
        ExpressionAttributeValues: skPrefix ? { ':pk': pk, ':p': skPrefix } : { ':pk': pk },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    out.push(...((r.Items ?? []) as Item[]));
    start = r.LastEvaluatedKey as Item | undefined;
  } while (start);
  return out;
}

const same = (a: Item, b: Item | undefined) => {
  if (!b) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)].filter((k) => !k.startsWith('aws:')));
  for (const k of keys) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  return true;
};

/** One step of the hand-back of `home`'s slot by me (d.region). Call until DONE. */
export async function handBack(d: HandBackDeps, home: string): Promise<HandBackResult> {
  const slot = await d.witness.send(
    new GetCommand({
      TableName: d.witnessTable,
      Key: { pk: `LEASE#${home}` },
      ConsistentRead: true,
    }),
  );
  if (slot.Item?.holder !== d.region)
    return { phase: 'NOT_HOLDER', holder: slot.Item?.holder as string | undefined };

  // ---- phase 1: return the blocks ------------------------------------------------------
  // Stamped with the slot epoch: adoption still running for THIS takeover won't re-take
  // them (lease.ts adoptSlotBlocks). A concurrent write of epoch n+1 is not an error:
  // the next pass re-reads.
  const slotEpoch = slot.Item.epoch as number;
  const returned: { eventId: string; block: string }[] = [];
  /** Every block of every active sale: phase 2 drains them ALL (ADR-0016). */
  const all: { eventId: string; block: string }[] = [];
  const toReturn: { eventId: string; block: string; epoch: number }[] = [];
  for (const eventId of await activeArmedEvents(d))
    for (const [block, b] of await blockHeads(d, eventId)) {
      all.push({ eventId, block });
      if (b.home !== home) continue;
      if (b.head.owner === d.region) toReturn.push({ eventId, block, epoch: b.head.epoch });
      returned.push({ eventId, block });
    }
  let wrote = 0;
  let raced = 0;
  await inParallel(toReturn, 16, async (t) => {
    const ok = await moveBlock(d, t.eventId, t.block, t.epoch, {
      owner_region: home,
      reason: 'HANDBACK',
      from_region: d.region,
      slot_epoch: slotEpoch,
    });
    if (ok) wrote++;
    else raced++;
  });
  if (wrote > 0 || raced > 0) return { phase: 'RETURNED_BLOCKS', blocks: wrote };

  // ---- phase 2: release the slot once the home replica has everything I have ---------
  let pending = 0;
  let example = '';
  const check = async (pk: string, skPrefix?: string) => {
    const [mine, theirs] = await Promise.all([
      queryAll(d.ddb, d.table, pk, skPrefix),
      queryAll(d.peerDdb, d.peerTable ?? d.table, pk, skPrefix),
    ]);
    const peer = new Map(theirs.map((it) => [it.sk as string, it]));
    for (const it of mine)
      if (!same(it, peer.get(it.sk as string))) {
        pending++;
        example ||= `${pk} ${it.sk as string}`;
      }
  };
  for (const { eventId, block } of returned) {
    await check(eventPk(eventId), `BLOCK#${block}#E#`);
    await check(seatPk(eventId, block));
  }
  // My OWN blocks too (ADR-0016): a sale I confirmed DEGRADED while holding the peer's slot
  // may exist only in my replica. Once the peer has its slot back it could take mine (if I
  // then die) and copy forward a view that lacks that sale; the model found exactly that.
  // Every seat SOLD in my snapshot must be SOLD (same order) at the peer. Holds don't
  // matter (a resold hold ends in the block-moved refund). The peer is read ~2 s after my
  // snapshot so sales still selling on my own blocks don't make this a moving target.
  const returnedKeys = new Set(returned.map((x) => `${x.eventId}|${x.block}`));
  const own = all.filter((x) => !returnedKeys.has(`${x.eventId}|${x.block}`));
  const mySold = new Map<string, Item[]>();
  for (const { eventId, block } of own) {
    const pk = seatPk(eventId, block);
    const sold = (await queryAll(d.ddb, d.table, pk)).filter((it) => it.status === 'SOLD');
    if (sold.length > 0) mySold.set(pk, sold);
  }
  if (mySold.size > 0) await new Promise((res) => setTimeout(res, d.drainDelayMs ?? 2_000));
  for (const [pk, sold] of mySold) {
    const peer = new Map(
      (await queryAll(d.peerDdb, d.peerTable ?? d.table, pk)).map((it) => [it.sk as string, it]),
    );
    for (const it of sold) {
      const p = peer.get(it.sk as string);
      if (p?.status !== 'SOLD' || p.order_id !== it.order_id) {
        pending++;
        example ||= `${pk} ${it.sk as string} (my SOLD not at peer)`;
      }
    }
  }
  if (pending > 0) return { phase: 'WAITING_FOR_REPLICATION', pending, example };

  const epoch = (slot.Item.epoch as number) + 1;
  try {
    await d.witness.send(
      new UpdateCommand({
        TableName: d.witnessTable,
        Key: { pk: `LEASE#${home}` },
        UpdateExpression:
          'SET holder = :home, epoch = :e, rvn = :r, handed_back_at = :t, handed_back_by = :me',
        ConditionExpression: 'holder = :me AND epoch = :cur',
        ExpressionAttributeValues: {
          ':home': home,
          ':e': epoch,
          ':r': randomUUID(),
          ':t': d.now(),
          ':me': d.region,
          ':cur': slot.Item.epoch,
        },
      }),
    );
  } catch (err) {
    if (isConditionalCheckFailed(err)) return { phase: 'NOT_HOLDER', holder: undefined };
    throw err;
  }
  return { phase: 'DONE', epoch, blocks: returned.length };
}
