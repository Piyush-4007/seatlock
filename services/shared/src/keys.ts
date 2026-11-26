/**
 * Every DynamoDB key format lives here and nowhere else (docs/design.md §4).
 * Epochs are zero-padded so lexicographic order == numeric order, which lets
 * "newest epoch first" be a plain descending Query.
 */

const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;

/** Ids end up inside keys separated by '#', so they must never contain one. */
export function assertId(kind: string, value: string): string {
  if (!ID_RE.test(value)) throw new Error(`invalid ${kind} id: ${JSON.stringify(value)}`);
  return value;
}

export const EPOCH_WIDTH = 6;
export const MAX_EPOCH = 10 ** EPOCH_WIDTH - 1;

export function padEpoch(n: number): string {
  if (!Number.isInteger(n) || n < 0 || n > MAX_EPOCH) throw new Error(`epoch out of range: ${n}`);
  return String(n).padStart(EPOCH_WIDTH, '0');
}

export function padShard(k: number): string {
  if (!Number.isInteger(k) || k < 0 || k > 999) throw new Error(`shard out of range: ${k}`);
  return String(k).padStart(3, '0');
}

export const META = 'META';

/** Event metadata + block ownership items share this partition. */
export const eventPk = (eventId: string) => `EVENT#${assertId('event', eventId)}`;
export const blockSk = (block: string, epoch: number) =>
  `BLOCK#${assertId('block', block)}#E#${padEpoch(epoch)}`;
export const blockPrefix = (block: string) => `BLOCK#${assertId('block', block)}#E#`;

/** Seat state: one partition per block keeps a flash crowd spread over many keys. */
export const seatPk = (eventId: string, block: string) =>
  `EVENT#${assertId('event', eventId)}#BLOCK#${assertId('block', block)}`;
export const seatSk = (seat: string, epoch: number) =>
  `SEAT#${assertId('seat', seat)}#E#${padEpoch(epoch)}`;
export const seatPrefix = (seat: string) => `SEAT#${assertId('seat', seat)}#E#`;

/** General admission: sharded remaining-capacity counters. */
export const gaPk = (eventId: string) => `EVENT#${assertId('event', eventId)}#GA`;
export const gaShardSk = (shard: number, epoch: number) =>
  `SHARD#${padShard(shard)}#E#${padEpoch(epoch)}`;

export const holdPk = (holdId: string) => `HOLD#${assertId('hold', holdId)}`;
export const idemPk = (key: string) => `IDEM#${key}`;
export const sweepPk = (region: string) => `SWEEP#${region}`;

/** Sparse GSI1 key for "holds expiring in this minute, in this region". */
export const minuteBucket = (epochMs: number) => Math.floor(epochMs / 60_000);
export const holdExpGsiPk = (region: string, bucket: number) => `HOLDEXP#${region}#${bucket}`;

/** Parses the epoch out of any `...#E#000042` sort key. */
export function epochOf(sk: string): number {
  const m = /#E#(\d+)$/.exec(sk);
  if (!m?.[1]) throw new Error(`no epoch in key ${sk}`);
  return Number(m[1]);
}

export function shardOf(sk: string): number {
  const m = /^SHARD#(\d+)#E#/.exec(sk);
  if (!m?.[1]) throw new Error(`not a shard key ${sk}`);
  return Number(m[1]);
}
