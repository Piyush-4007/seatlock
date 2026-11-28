/**
 * History checker (a small Jepsen-style verifier) for one load-test run.
 *
 *   pnpm --filter @seatlock/loadtest check -- --dir results/<runId> --event <id>
 *
 * Inputs: every operation the k6 clients logged (what each buyer was *told*), plus
 * the final table state. Verdicts:
 *   G1  confirmed tickets <= capacity
 *   G2  no seat confirmed to two different orders (from client histories)
 *   DB  seats SOLD in the table == seats confirmed to clients (no ghost sales)
 *   G6  fairness: rank correlation between join time and queue position
 * Plus latency percentiles per operation, throughput, and DynamoDB throttling.
 */
import { CloudWatchClient, GetMetricStatisticsCommand } from '@aws-sdk/client-cloudwatch';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { makeDocClient } from '@seatlock/shared/ddb';
import { seatPk } from '@seatlock/shared/keys';

const { values: v } = parseArgs({
  options: {
    dir: { type: 'string' },
    event: { type: 'string' },
    region: { type: 'string', default: 'ap-south-1' },
    table: { type: 'string', default: 'seatlock' },
    capacity: { type: 'string' },
    blocks: { type: 'string' },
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
  run: string;
  b?: string;
  pos?: number;
  seat?: string;
  order?: string;
  hold?: string;
  state?: string;
  ticketMs?: number;
  waitMs?: number;
}

// ---- load histories -----------------------------------------------------------
const ops: Op[] = [];
for (const d of readdirSync(dir)) {
  const p = path.join(dir, d, 'ops.jsonl.gz');
  if (!statSync(path.join(dir, d)).isDirectory() || !existsSync(p)) continue;
  for (const line of gunzipSync(readFileSync(p)).toString('utf8').split('\n')) {
    const i = line.indexOf('{');
    if (i < 0) continue;
    try {
      // k6 console output lines may be wrapped (e.g. msg="..."); take the JSON object.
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
const meta = existsSync(path.join(dir, 'meta.json'))
  ? JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8'))
  : {};

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};
const by = <K extends string>(xs: Op[], f: (o: Op) => K) =>
  xs.reduce<Record<string, number>>((m, o) => ((m[f(o)] = (m[f(o)] ?? 0) + 1), m), {});

// ---- per-op latency & status --------------------------------------------------------
const opNames = [...new Set(ops.map((o) => o.op))];
const perOp = Object.fromEntries(
  opNames.map((name) => {
    const xs = ops.filter((o) => o.op === name);
    const ms = xs.map((o) => o.ms);
    return [
      name,
      {
        count: xs.length,
        status: by(xs, (o) => `${o.s}${o.c ? ':' + o.c : ''}`),
        p50: pct(ms, 50),
        p95: pct(ms, 95),
        p99: pct(ms, 99),
        max: pct(ms, 100),
      },
    ];
  }),
);
const t0 = Math.min(...ops.map((o) => o.at));
const t1 = Math.max(...ops.map((o) => o.at));
const peakPerSecond = (name: string) => {
  const buckets = new Map<number, number>();
  for (const o of ops)
    if (o.op === name && o.s < 400)
      buckets.set(Math.floor(o.at / 1000), (buckets.get(Math.floor(o.at / 1000)) ?? 0) + 1);
  return Math.max(0, ...buckets.values());
};

// ---- G1 / G2 from client histories ------------------------------------------------------
const finals = ops.filter((o) => o.op === 'final');
const confirmed = finals.filter((o) => o.state === 'CONFIRMED');
const seatToOrders = new Map<string, Set<string>>();
for (const o of confirmed) {
  if (o.seat === 'GA') continue; // general admission: no specific seat (G1 by count only)
  const set = seatToOrders.get(o.seat!) ?? new Set<string>();
  set.add(o.order!);
  seatToOrders.set(o.seat!, set);
}
const doubleSold = [...seatToOrders.entries()]
  .filter(([, s]) => s.size > 1)
  .map(([seat, s]) => ({ seat, orders: [...s] }));
const capacity = Number(v.capacity ?? Number(meta.blocks ?? 0) * Number(meta['block-size'] ?? 0));

// ---- DB cross-check ---------------------------------------------------------------------
const ddb = makeDocClient({ region: v.region });
const blocks = Number(v.blocks ?? meta.blocks ?? 0);
let dbSold = 0;
const dbSoldSeats = new Set<string>();
for (let b = 1; b <= blocks; b++) {
  const block = `B${String(b).padStart(3, '0')}`;
  let start: Record<string, unknown> | undefined;
  do {
    const r = await ddb.send(
      new QueryCommand({
        TableName: v.table,
        KeyConditionExpression: 'pk = :pk',
        ExpressionAttributeValues: { ':pk': seatPk(v.event!, block) },
        ConsistentRead: true,
        ExclusiveStartKey: start,
      }),
    );
    for (const it of r.Items ?? []) {
      if (it.status === 'SOLD') {
        dbSold++;
        dbSoldSeats.add(`${block}/${/^SEAT#([^#]+)#/.exec(it.sk as string)![1]}`);
      }
    }
    start = r.LastEvaluatedKey;
  } while (start);
}
const clientSeats = new Set(confirmed.filter((o) => o.seat !== 'GA').map((o) => o.seat!));
const soldNotTold = [...dbSoldSeats].filter((s) => !clientSeats.has(s)); // client gave up polling before CONFIRMED
const toldNotSold = [...clientSeats].filter((s) => !dbSoldSeats.has(s)); // would be a real bug

// ---- G6 fairness: Spearman(join time, position) -----------------------------------------
const joins = ops.filter((o) => o.op === 'join' && o.s === 201 && typeof o.pos === 'number');
function spearman(xs: number[], ys: number[]) {
  const rank = (a: number[]) => {
    const idx = a.map((x, i) => [x, i] as const).sort((p, q) => p[0] - q[0]);
    const r = new Array<number>(a.length);
    idx.forEach(([, i], k) => (r[i] = k));
    return r;
  };
  const rx = rank(xs);
  const ry = rank(ys);
  const n = xs.length;
  const d2 = rx.reduce((s, r, i) => s + (r - ry[i]!) ** 2, 0);
  return n > 1 ? 1 - (6 * d2) / (n * (n * n - 1)) : null;
}
// The client logs *response* time; subtract its latency to approximate arrival at the server.
const fairness =
  joins.length > 1
    ? spearman(
        joins.map((o) => o.at - o.ms),
        joins.map((o) => o.pos!),
      )
    : null;

// ---- CloudWatch: DynamoDB throttling during the run ---------------------------------------
// DynamoDB metrics reach CloudWatch 1-3 min late. Reading them right after the run used to
// report 0 throttles while tens of thousands had happened (Sprint 4). So: read every replica
// region, wait until the run's last minute is published, and report null if it never is.
const metric = async (
  region: string,
  name: string,
  dims: { Name: string; Value: string }[],
): Promise<{ sum: number; lastAt: number }> => {
  const cw = new CloudWatchClient({ region });
  const r = await cw.send(
    new GetMetricStatisticsCommand({
      Namespace: 'AWS/DynamoDB',
      MetricName: name,
      Dimensions: dims,
      StartTime: new Date(t0 - 60_000),
      EndTime: new Date(t1 + 60_000),
      Period: 60,
      Statistics: ['Sum'],
    }),
  );
  const dp = r.Datapoints ?? [];
  return {
    sum: dp.reduce((s, d) => s + (d.Sum ?? 0), 0),
    lastAt: Math.max(0, ...dp.map((d) => d.Timestamp?.getTime() ?? 0)),
  };
};
const throttleRegions = ['ap-south-1', 'ap-south-2'];
async function readThrottles() {
  const table = [{ Name: 'TableName', Value: v.table! }];
  const out = { writeThrottleEvents: 0, throttledTransactWrites: 0, published: true };
  for (const region of throttleRegions) {
    // The table writes every minute of a run, so its last datapoint shows how far CW has got.
    const wcu = await metric(region, 'ConsumedWriteCapacityUnits', table);
    if (wcu.lastAt < t1 - 60_000) out.published = false;
    out.writeThrottleEvents += (await metric(region, 'WriteThrottleEvents', table)).sum;
    out.throttledTransactWrites += (
      await metric(region, 'ThrottledRequests', [
        ...table,
        { Name: 'Operation', Value: 'TransactWriteItems' },
      ])
    ).sum;
  }
  return out;
}
let throttles = await readThrottles();
for (let i = 0; i < 6 && !throttles.published; i++) {
  await new Promise((res) => setTimeout(res, 30_000));
  throttles = await readThrottles();
}
const ddbThrottles = throttles.published
  ? {
      writeThrottleEvents: throttles.writeThrottleEvents,
      throttledTransactWrites: throttles.throttledTransactWrites,
    }
  : { writeThrottleEvents: null, throttledTransactWrites: null }; // CloudWatch not caught up

const funnel = {
  buyersJoined: ops.filter((o) => o.op === 'join' && o.s === 201).length,
  admitted: ops.filter((o) => o.op === 'admitted' && (o as Op & { ok?: boolean }).ok).length,
  holds: ops.filter((o) => o.op === 'hold' && o.s === 201).length,
  orders: ops.filter((o) => o.op === 'order' && o.s === 201).length,
  paid: ops.filter((o) => o.op === 'pay' && o.s === 200).length,
  confirmed: confirmed.length,
  finalStates: by(finals, (o) => o.state ?? 'NONE'),
};

const report = {
  runId: meta.runId,
  event: v.event,
  window: { start: new Date(t0).toISOString(), seconds: Math.round((t1 - t0) / 1000) },
  load: {
    requests: ops.length,
    joinsPeakPerS: Math.max(peakPerSecond('join'), peakPerSecond('join_only')),
    holdsPeakPerS: peakPerSecond('hold'),
  },
  funnel,
  latencyMs: perOp,
  timeToTicketMs: {
    p50: pct(
      confirmed.map((o) => o.ticketMs!),
      50,
    ),
    p95: pct(
      confirmed.map((o) => o.ticketMs!),
      95,
    ),
    p99: pct(
      confirmed.map((o) => o.ticketMs!),
      99,
    ),
  },
  queueWaitMs: {
    p50: pct(
      ops.filter((o) => o.op === 'admitted').map((o) => o.waitMs!),
      50,
    ),
    p99: pct(
      ops.filter((o) => o.op === 'admitted').map((o) => o.waitMs!),
      99,
    ),
  },
  fairnessSpearman: fairness,
  ddbThrottles,
  checks: {
    G1_confirmedWithinCapacity: capacity > 0 ? confirmed.length <= capacity : null,
    G2_noSeatConfirmedTwice: doubleSold.length === 0,
    DB_everyConfirmedSeatIsSold: toldNotSold.length === 0,
    DB_soldSeats: dbSold,
    DB_soldButClientNotYetTold: soldNotTold.length,
  },
  violations: { doubleSold: doubleSold.slice(0, 20), toldNotSold: toldNotSold.slice(0, 20) },
};
const pass =
  report.checks.G1_confirmedWithinCapacity !== false &&
  report.checks.G2_noSeatConfirmedTwice &&
  report.checks.DB_everyConfirmedSeatIsSold;
writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ ...report, pass }, null, 2));
console.log(
  JSON.stringify(
    {
      ...report,
      latencyMs: Object.fromEntries(
        Object.entries(perOp).map(([k, x]) => [
          k,
          { n: x.count, p50: x.p50, p99: x.p99, status: x.status },
        ]),
      ),
      pass,
    },
    null,
    2,
  ),
);
process.exit(pass ? 0 : 1);
