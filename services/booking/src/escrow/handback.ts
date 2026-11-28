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
 *    have for those blocks (replication drained), compare-and-set the witness slot back
 *    to the peer (epoch + 1). The peer's lease loop then renews and it sells again.
 *
 * The model rejected two simpler versions: one step (the peer sold seats again before
 * it had seen my sales) and waiting for the ownership items only (a seat write still in
 * flight, ~1 in 20-90k runs). See ADR-0012.
 */
import { randomUUID } from 'node:crypto';
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { isConditionalCheckFailed, type Doc } from '@seatlock/shared/ddb';
import { blockSk, epochOf, eventPk, seatPk } from '@seatlock/shared/keys';
import { ARMED_PK, type LeaseDeps } from './lease.js';

export interface HandBackDeps extends LeaseDeps {
  /** The home region's replica of the same table (read only). */
  peerDdb: Doc;
  /** Table name in the home region (same as `table` in production; tests may differ). */
  peerTable?: string;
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

/** Per block: its epoch-1 owner (home) and newest ownership item. */
async function blocksOf(d: HandBackDeps, eventId: string) {
  const items = await queryAll(d.ddb, d.table, eventPk(eventId), 'BLOCK#');
  const byBlock = new Map<string, { home?: string; epoch: number; owner: string }>();
  for (const it of items) {
    const block = /^BLOCK#([^#]+)#E#/.exec(it.sk as string)![1]!;
    const e = epochOf(it.sk as string);
    const cur = byBlock.get(block) ?? { epoch: 0, owner: '' };
    if (e === 1) cur.home = it.owner_region as string;
    if (e > cur.epoch) {
      cur.epoch = e;
      cur.owner = it.owner_region as string;
    }
    byBlock.set(block, cur);
  }
  return byBlock;
}

async function armedEvents(d: HandBackDeps): Promise<string[]> {
  const items = await queryAll(d.ddb, d.table, ARMED_PK);
  return items.map((it) => it.event_id as string);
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
  const events = await armedEvents(d);
  const returned: { eventId: string; block: string }[] = [];
  let wrote = 0;
  for (const eventId of events) {
    for (const [block, b] of await blocksOf(d, eventId)) {
      if (b.home !== home) continue;
      if (b.owner === d.region) {
        await d.ddb.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: d.table,
                  Item: {
                    pk: eventPk(eventId),
                    sk: blockSk(block, b.epoch + 1),
                    type: 'BLOCK',
                    owner_region: home,
                    reason: 'HANDBACK',
                    from_region: d.region,
                    created_at: d.now(),
                  },
                  ConditionExpression: 'attribute_not_exists(pk)',
                },
              },
              {
                Update: {
                  TableName: d.table,
                  Key: { pk: eventPk(eventId), sk: blockSk(block, b.epoch) },
                  UpdateExpression: 'SET superseded_by = :n',
                  ExpressionAttributeValues: { ':n': b.epoch + 1 },
                },
              },
            ],
          }),
        );
        wrote++;
      }
      returned.push({ eventId, block });
    }
  }
  if (wrote > 0) return { phase: 'RETURNED_BLOCKS', blocks: wrote };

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
