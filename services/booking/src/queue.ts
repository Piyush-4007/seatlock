/**
 * Virtual waiting room (G6).
 *
 * Join: atomically increment one of N counter shards. The global position is
 * `seq * N + shard`, so positions are unique and interleave across shards in
 * roughly arrival order. N = 1 is the naive single hot counter (the first
 * bottleneck the Sprint 3 load test is designed to hit).
 *
 * Admission needs no writer at all: the "admitted up to" line is a pure function
 * of time, `burst + rate * (now - saleOpenAt)`, read from the event's config. A
 * status check is a signature check plus arithmetic, so polling scales freely.
 */
import { randomBytes } from 'node:crypto';
import { GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { AppError } from '@seatlock/shared/errors';
import { META, assertId, eventPk } from '@seatlock/shared/keys';
import {
  admissionNonce,
  signAdmission,
  signQueueTicket,
  verifyQueueTicket,
} from '@seatlock/shared/tokens';
import type { BookingDeps } from './holds.js';

export interface QueueConfig {
  shards: number;
  /** Admissions per second after the sale opens. */
  admitRate: number;
  /** Positions admitted the instant the sale opens. */
  admitBurst: number;
  saleOpenAtMs: number;
  /** Admission tokens live this long (seconds). */
  admissionTtlS: number;
}

export interface QueueDeps extends BookingDeps {
  admissionKey: () => Promise<string>;
  /**
   * Multi-region: this region writes only shards with `shard % regionCount === regionIndex`,
   * so no counter item ever has two writers (MREC would resolve them last-writer-wins).
   */
  regionIndex?: number;
  regionCount?: number;
}

/**
 * The shard is part of the PARTITION key. (Sort-key shards under one partition key share
 * that partition's ~1,000 writes/s, which load test B measured: no relief at all.)
 */
const queuePk = (eventId: string, shard: number) =>
  `QUEUE#${assertId('event', eventId)}#S${String(shard).padStart(3, '0')}`;

const configCache = new Map<string, { cfg: QueueConfig; at: number }>();

export async function queueConfig(d: BookingDeps, eventId: string): Promise<QueueConfig> {
  const hit = configCache.get(eventId);
  if (hit && d.now() - hit.at < 5_000) return hit.cfg;
  const r = await d.ddb.send(
    new GetCommand({ TableName: d.table, Key: { pk: eventPk(eventId), sk: META } }),
  );
  if (!r.Item) throw new AppError(404, 'EVENT_NOT_FOUND', 'No such event');
  const cfg: QueueConfig = {
    shards: (r.Item.queue_shards as number | undefined) ?? 1,
    admitRate: (r.Item.admit_rate as number | undefined) ?? 100,
    admitBurst: (r.Item.admit_burst as number | undefined) ?? 100,
    saleOpenAtMs: (r.Item.sale_open_at as number | undefined) ?? 0,
    admissionTtlS: (r.Item.admission_ttl_s as number | undefined) ?? 600,
  };
  configCache.set(eventId, { cfg, at: d.now() });
  return cfg;
}

export function admittedUpTo(cfg: QueueConfig, nowMs: number): number {
  if (nowMs < cfg.saleOpenAtMs) return -1;
  return cfg.admitBurst + Math.floor(((nowMs - cfg.saleOpenAtMs) / 1000) * cfg.admitRate) - 1;
}

export interface JoinResult {
  ticket: string;
  position: number;
  buyerId: string;
}

export async function joinQueue(d: QueueDeps, eventId: string): Promise<JoinResult> {
  const cfg = await queueConfig(d, eventId);
  const rnd = d.random ?? Math.random;
  const rc = d.regionCount ?? 1;
  const ri = d.regionIndex ?? 0;
  const shards = Math.ceil(Math.max(cfg.shards, rc) / rc) * rc; // multiple of regionCount
  const shard = Math.floor(rnd() * (shards / rc)) * rc + ri;
  const r = await d.ddb.send(
    new UpdateCommand({
      TableName: d.table,
      Key: { pk: queuePk(eventId, shard), sk: 'SEQ' },
      UpdateExpression: 'ADD seq :one',
      ExpressionAttributeValues: { ':one': 1 },
      ReturnValues: 'UPDATED_NEW',
    }),
  );
  const seq = (r.Attributes?.seq as number) - 1; // 0-based
  const position = seq * shards + shard;
  const buyerId = `u${randomBytes(9)
    .toString('base64url')
    .replace(/[^A-Za-z0-9]/g, 'x')}`;
  const ticket = signQueueTicket(await d.admissionKey(), {
    eventId,
    buyerId,
    position,
    joinedAtS: Math.floor(d.now() / 1000),
  });
  return { ticket, position, buyerId };
}

export type StatusResult =
  | { state: 'WAITING'; position: number; admittedUpTo: number; etaSeconds: number }
  | {
      state: 'ADMITTED';
      position: number;
      admissionToken: string;
      expiresAt: string;
      buyerId: string;
    };

export async function queueStatus(d: QueueDeps, ticketToken: string): Promise<StatusResult> {
  const key = await d.admissionKey();
  const t = verifyQueueTicket(key, ticketToken);
  if (!t) throw new AppError(401, 'BAD_TICKET', 'Queue ticket invalid');
  const cfg = await queueConfig(d, t.eventId);
  const now = d.now();
  const line = admittedUpTo(cfg, now);
  if (t.position > line) {
    const ahead = t.position - line;
    const startWait = now < cfg.saleOpenAtMs ? (cfg.saleOpenAtMs - now) / 1000 : 0;
    return {
      state: 'WAITING',
      position: t.position,
      admittedUpTo: line,
      etaSeconds: Math.ceil(startWait + ahead / Math.max(cfg.admitRate, 0.001)),
    };
  }
  const expS = Math.floor(now / 1000) + cfg.admissionTtlS;
  return {
    state: 'ADMITTED',
    position: t.position,
    buyerId: t.buyerId,
    admissionToken: signAdmission(key, {
      eventId: t.eventId,
      buyerId: t.buyerId,
      expS,
      nonce: admissionNonce(key, t),
    }),
    expiresAt: new Date(expS * 1000).toISOString(),
  };
}
