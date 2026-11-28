import { BatchWriteCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { Doc } from '@seatlock/shared/ddb';
import { META, blockSk, eventPk, gaPk, gaShardSk, seatPk, seatSk } from '@seatlock/shared/keys';

export interface CreateEventInput {
  eventId: string;
  name: string;
  mode: 'SEATED' | 'GA';
  capacity: number;
  /** SEATED: seats per block. */
  blockSize?: number;
  /** GA: number of counter shards. */
  shards?: number;
  /**
   * Initial owner per block/shard index. Sprint 1: everything owned by one region.
   * Sprint 4: a demand-weighted split across the two regions.
   */
  ownerFor: (index: number) => string;
  saleOpenAt?: number;
  /** Price per seat / GA place, in paise. Default ₹1,000. */
  pricePaise?: number;
  /** Waiting room: counter shards (1 = single hot counter), admissions/s, initial burst. */
  queueShards?: number;
  admitRate?: number;
  admitBurst?: number;
  admissionTtlS?: number;
  /**
   * ESCROW (Seatlock, default), NAIVE (baseline B2: any region writes any seat) or SINGLE
   * (baseline B1: one primary region owns every block and confirms without waiting for
   * the other region; the other region is an async standby).
   */
  consistency?: 'ESCROW' | 'NAIVE' | 'SINGLE';
}

export interface EventLayout {
  eventId: string;
  mode: 'SEATED' | 'GA';
  blocks: { block: string; owner: string; seats: string[] }[];
  shards: { shard: number; owner: string; capacity: number }[];
}

const blockName = (i: number) => `B${String(i + 1).padStart(3, '0')}`;
const seatName = (i: number) => `S${String(i + 1).padStart(3, '0')}`;

export function planEvent(input: CreateEventInput): {
  layout: EventLayout;
  items: Record<string, unknown>[];
} {
  const now = Date.now();
  const items: Record<string, unknown>[] = [
    {
      pk: eventPk(input.eventId),
      sk: META,
      type: 'EVENT',
      name: input.name,
      mode: input.mode,
      capacity: input.capacity,
      price_paise: input.pricePaise ?? 100_000,
      block_size: input.blockSize,
      shards: input.shards,
      sale_open_at: input.saleOpenAt ?? now,
      created_at: now,
      queue_shards: input.queueShards ?? 1,
      admit_rate: input.admitRate ?? 100,
      admit_burst: input.admitBurst ?? 100,
      admission_ttl_s: input.admissionTtlS ?? 600,
      consistency: input.consistency ?? 'ESCROW',
      n_blocks: input.mode === 'SEATED' ? Math.ceil(input.capacity / (input.blockSize ?? 50)) : 0,
    },
  ];
  const layout: EventLayout = { eventId: input.eventId, mode: input.mode, blocks: [], shards: [] };

  if (input.mode === 'SEATED') {
    const size = input.blockSize ?? 50;
    const nBlocks = Math.ceil(input.capacity / size);
    for (let b = 0; b < nBlocks; b++) {
      const block = blockName(b);
      const owner = input.ownerFor(b);
      items.push({
        pk: eventPk(input.eventId),
        sk: blockSk(block, 1),
        type: 'BLOCK',
        owner_region: owner,
        reason: 'INITIAL',
        created_at: now,
      });
      const seats: string[] = [];
      for (let s = 0; s < size && b * size + s < input.capacity; s++) {
        const seat = seatName(s);
        seats.push(seat);
        items.push({
          pk: seatPk(input.eventId, block),
          sk: seatSk(seat, 1),
          type: 'SEAT',
          status: 'AVAILABLE',
          written_at: now,
        });
      }
      layout.blocks.push({ block, owner, seats });
    }
  } else {
    const n = input.shards ?? 10;
    const base = Math.floor(input.capacity / n);
    for (let k = 0; k < n; k++) {
      const capacity = base + (k < input.capacity % n ? 1 : 0);
      const owner = input.ownerFor(k);
      items.push({
        pk: gaPk(input.eventId),
        sk: gaShardSk(k, 1),
        type: 'GA_SHARD',
        owner_region: owner,
        remaining: capacity,
        capacity,
        reason: 'INITIAL',
        created_at: now,
      });
      layout.shards.push({ shard: k, owner, capacity });
    }
  }
  return { layout, items };
}

/** Writes an event. Not idempotent across different layouts: use a fresh eventId. */
export async function createEvent(
  ddb: Doc,
  table: string,
  input: CreateEventInput,
): Promise<EventLayout> {
  const { layout, items } = planEvent(input);
  const [meta, ...rest] = items;
  await ddb.send(
    new PutCommand({
      TableName: table,
      Item: meta,
      ConditionExpression: 'attribute_not_exists(pk)',
    }),
  );
  for (let i = 0; i < rest.length; i += 25) {
    let req: Record<string, { PutRequest: { Item: Record<string, unknown> } }[]> | undefined = {
      [table]: rest.slice(i, i + 25).map((Item) => ({ PutRequest: { Item } })),
    };
    for (let attempt = 0; req && Object.keys(req).length > 0; attempt++) {
      if (attempt > 8) throw new Error('BatchWrite kept returning unprocessed items');
      if (attempt > 0) await new Promise((r) => setTimeout(r, 50 * 2 ** attempt));
      const out = await ddb.send(new BatchWriteCommand({ RequestItems: req }));
      req = out.UnprocessedItems as typeof req;
    }
  }
  return layout;
}
