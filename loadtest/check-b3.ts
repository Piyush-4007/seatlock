/**
 * History checker for baseline B3 (k6/b3.js on the MRSC table). Same verdicts as check.ts:
 *   G1  confirmed tickets <= capacity
 *   G2  no seat confirmed to two different holds (from client histories)
 *   DB  seats SOLD in the table == seats confirmed to clients
 *
 *   pnpm --filter @seatlock/loadtest exec tsx check-b3.ts --dir results/<runId> --event <id>
 */
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { makeDocClient } from '@seatlock/shared/ddb';

const { values: v } = parseArgs({
  options: {
    dir: { type: 'string' },
    event: { type: 'string' },
    region: { type: 'string', default: 'ap-south-1' },
  },
});
if (!v.dir || !v.event) throw new Error('--dir and --event required');
const dir = path.resolve(v.dir);

interface Op {
  op: string;
  s: number;
  c?: string;
  ms: number;
  at: number;
  seat?: string;
  hold?: string;
  state?: string;
  ticketMs?: number;
}
const ops: Op[] = [];
for (const d of readdirSync(dir)) {
  const p = path.join(dir, d, 'ops.jsonl.gz');
  if (!statSync(path.join(dir, d)).isDirectory() || !existsSync(p)) continue;
  for (const line of gunzipSync(readFileSync(p)).toString('utf8').split('\n')) {
    const i = line.indexOf('{');
    if (i < 0) continue;
    try {
      let raw = line.slice(i);
      if (raw.endsWith('"') || raw.includes('\\"'))
        raw = JSON.parse(`"${raw.replace(/" source=console$/, '').replace(/"$/, '')}"`);
      ops.push(JSON.parse(raw) as Op);
    } catch {
      /* not an op line */
    }
  }
}
if (ops.length === 0) throw new Error(`no ops found under ${dir}`);
const meta = JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<
  string,
  string
>;
const blocks = Number(meta.blocks);
const blockSize = Number(meta['block-size']);
const capacity = blocks * blockSize;

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const stat = (name: string) => {
  const xs = ops.filter((o) => o.op === name);
  const status: Record<string, number> = {};
  for (const o of xs)
    status[`${o.s}${o.c ? ':' + o.c : ''}`] = (status[`${o.s}${o.c ? ':' + o.c : ''}`] ?? 0) + 1;
  return {
    n: xs.length,
    p50: pct(
      xs.map((o) => o.ms),
      50,
    ),
    p99: pct(
      xs.map((o) => o.ms),
      99,
    ),
    status,
  };
};

const confirmed = ops.filter((o) => o.op === 'final' && o.state === 'CONFIRMED');
const bySeat = new Map<string, Set<string>>();
for (const o of confirmed) {
  const s = bySeat.get(o.seat!) ?? new Set<string>();
  s.add(o.hold!);
  bySeat.set(o.seat!, s);
}
const doubleSold = [...bySeat].filter(([, h]) => h.size > 1).map(([seat]) => seat);

// DB: every SOLD seat in the table (strongly consistent read).
const ddb = makeDocClient({ region: v.region });
let sold = 0;
const soldSeats = new Set<string>();
for (let b = 1; b <= blocks; b++) {
  const block = `B${String(b).padStart(3, '0')}`;
  let start: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: 'seatlock-b3',
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': `B3#${v.event}#${block}` },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    for (const it of r.Items ?? [])
      if (it.status === 'SOLD') {
        sold++;
        soldSeats.add(`${block}/${it.sk as string}`);
      }
    start = r.LastEvaluatedKey;
  } while (start);
}
const toldNotSold = [...bySeat.keys()].filter((s) => !soldSeats.has(s));
const t0 = Math.min(...ops.map((o) => o.at));
const t1 = Math.max(...ops.map((o) => o.at));
const report = {
  runId: meta.runId,
  event: v.event,
  baseline: 'B3 (MRSC: Mumbai + Singapore, Tokyo witness)',
  window: { start: new Date(t0).toISOString(), seconds: Math.round((t1 - t0) / 1000) },
  load: {
    holdsPeakPerS: (() => {
      const m = new Map<number, number>();
      for (const o of ops)
        if (o.op === 'hold' && o.s === 201)
          m.set(Math.floor(o.at / 1000), (m.get(Math.floor(o.at / 1000)) ?? 0) + 1);
      return Math.max(0, ...m.values());
    })(),
  },
  funnel: {
    buyers: new Set(ops.filter((o) => o.op === 'hold').map((o) => (o as { b?: string }).b)).size,
    holds: ops.filter((o) => o.op === 'hold' && o.s === 201).length,
    confirmed: confirmed.length,
  },
  latencyMs: { hold: stat('hold'), confirm: stat('final') },
  timeToTicketMs: {
    p50: pct(
      confirmed.map((o) => o.ticketMs!),
      50,
    ),
    p99: pct(
      confirmed.map((o) => o.ticketMs!),
      99,
    ),
  },
  checks: {
    capacity,
    G1_confirmedWithinCapacity: confirmed.length <= capacity,
    G2_noSeatConfirmedTwice: doubleSold.length === 0,
    DB_soldSeats: sold,
    DB_everyConfirmedSeatIsSold: toldNotSold.length === 0,
  },
  violations: { doubleSold: doubleSold.slice(0, 20), toldNotSold: toldNotSold.slice(0, 20) },
  pass: confirmed.length <= capacity && doubleSold.length === 0 && toldNotSold.length === 0,
};
writeFileSync(path.join(dir, 'report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
process.exit(report.pass ? 0 : 2);
