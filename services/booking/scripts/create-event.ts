/**
 * Creates a test event in the Seatlock table.
 *
 *   . .\scripts\aws-env.ps1          (from the repo root, loads creds)
 *   pnpm --filter @seatlock/booking create-event --event demo1 --mode SEATED --capacity 100
 *
 * Options: --event <id> --mode SEATED|GA --capacity <n> [--block-size 50] [--shards 10]
 *          [--region ap-south-1] [--owner ap-south-1] [--endpoint http://localhost:8000]
 */
import { parseArgs } from 'node:util';
import { makeDocClient } from '@seatlock/shared/ddb';
import { TABLE_NAME } from '@seatlock/shared/table';
import { armEvent } from '../src/escrow/lease.js';
import { createEvent } from '../src/events.js';

const { values } = parseArgs({
  options: {
    event: { type: 'string' },
    name: { type: 'string' },
    mode: { type: 'string', default: 'SEATED' },
    capacity: { type: 'string', default: '100' },
    'block-size': { type: 'string', default: '50' },
    shards: { type: 'string', default: '10' },
    region: { type: 'string', default: 'ap-south-1' },
    owner: { type: 'string' },
    endpoint: { type: 'string' },
    table: { type: 'string', default: TABLE_NAME },
    'queue-shards': { type: 'string', default: '1' },
    'admit-rate': { type: 'string', default: '100' },
    'admit-burst': { type: 'string', default: '100' },
    'sale-open-in': { type: 'string', default: '0' },
    /** Fraction of blocks owned by Mumbai (rest: Hyderabad). Omit for single-region (all --owner). */
    split: { type: 'string' },
    naive: { type: 'boolean', default: false },
    /** Baseline B1: every block owned by Mumbai, confirmed without waiting for Hyderabad. */
    single: { type: 'boolean', default: false },
    'armed-minutes': { type: 'string', default: '120' },
  },
});

if (!values.event) throw new Error('--event is required');
const mode = values.mode === 'GA' ? 'GA' : 'SEATED';
const owner = values.owner ?? values.region!;
const ddb = makeDocClient({
  region: values.region,
  ...(values.endpoint ? { endpoint: values.endpoint } : {}),
});

const layout = await createEvent(ddb, values.table!, {
  eventId: values.event,
  name: values.name ?? values.event,
  mode,
  capacity: Number(values.capacity),
  blockSize: Number(values['block-size']),
  shards: Number(values.shards),
  ownerFor: (i) =>
    values.split === undefined
      ? owner
      : (i * 7919) % 100 < Math.round(Number(values.split) * 100) // spread, not first-N
        ? 'ap-south-1'
        : 'ap-south-2',
  consistency: values.naive ? 'NAIVE' : values.single ? 'SINGLE' : 'ESCROW',
  queueShards: Number(values['queue-shards']),
  admitRate: Number(values['admit-rate']),
  admitBurst: Number(values['admit-burst']),
  saleOpenAt: Date.now() + Number(values['sale-open-in']) * 1000,
});

// Arm the lease renewer / takeover watchdog for the sale window (escrow, design §5.4).
await armEvent(
  ddb,
  values.table!,
  values.event,
  Date.now() +
    Number(values['sale-open-in'] ?? 0) * 1000 +
    Number(values['armed-minutes']) * 60_000,
);

console.log(
  JSON.stringify(
    {
      eventId: layout.eventId,
      mode: layout.mode,
      blocks: layout.blocks.map((b) => ({ block: b.block, owner: b.owner, seats: b.seats.length })),
      shards: layout.shards,
    },
    null,
    2,
  ),
);
