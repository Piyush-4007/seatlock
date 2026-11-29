/**
 * Region-kill drill report: timings + failover graph, built only from recorded data.
 *
 *   pnpm --filter @seatlock/chaos report --name drill3
 *
 * Inputs: chaos/results/<name>.log (drill steps), chaos/results/<name>.jsonl (watcher,
 * 1 Hz), loadtest/results/<runId ending in -name>/<runner>/ops.jsonl.gz (what clients saw).
 * Outputs: chaos/results/<name>-report.json and <name>-failover.svg.
 *
 * "Mumbai seats" = blocks whose epoch-1 owner is Mumbai, recognised as blocks Mumbai sold
 * before the kill (SEATED holds are never forwarded, so only the owner sells a block).
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { makeDocClient } from '@seatlock/shared/ddb';
import { TABLE_NAME } from '@seatlock/shared/table';

const { values } = parseArgs({ options: { name: { type: 'string' } } });
const name = values.name;
if (!name) throw new Error('--name required');
const here = new URL('./results/', import.meta.url);
const runs = new URL('../loadtest/results/', import.meta.url);

// ---- drill steps ---------------------------------------------------------------------
const steps = readFileSync(new URL(`${name}.log`, here), 'utf8').split('\n');
const stepAt = (re: RegExp) => {
  const l = steps.find((s) => re.test(s));
  return l ? Date.parse(l.slice(0, l.indexOf(' '))) : undefined;
};
const kill = stepAt(/ KILL /)!;
const restore = stepAt(/ RESTORE /)!;
const handBackDone = stepAt(/"phase":"DONE"/);
const loadStart = stepAt(/ LOAD STARTED/)!;

// ---- watcher -------------------------------------------------------------------------
interface Sample {
  at: number;
  lease: { holder?: string; epoch?: number };
  fence: { mum: { status?: string; leftMs?: number } };
  health: { mum: { s: number } };
  r53: { mum: string | null };
}
const samples = readFileSync(new URL(`${name}.jsonl`, here), 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Sample);
const firstAfter = (t: number, p: (s: Sample) => boolean) =>
  samples.find((s) => s.at >= t && p(s))?.at;
const fenceLapsed = firstAfter(kill, (s) => (s.fence.mum.leftMs ?? 0) <= 0);
const takenOver = firstAfter(kill, (s) => s.lease.holder === 'ap-south-2');
const r53Out = firstAfter(kill, (s) => s.r53.mum === '0/16' || s.r53.mum === '0/15');
const slotHome = handBackDone
  ? firstAfter(handBackDone, (s) => s.lease.holder === 'ap-south-1')
  : undefined;

// ---- client history ------------------------------------------------------------------
const runDir = readdirSync(runs)
  .filter((d) => d.endsWith(`-${name}`))
  .sort()
  .pop();
if (!runDir) throw new Error(`no loadtest/results/*-${name}`);
interface Op {
  op: string;
  s: number;
  at: number;
  rg?: string;
  seat?: string;
  c?: string;
}
const ops: Op[] = [];
for (const r of readdirSync(new URL(`${runDir}/`, runs), { withFileTypes: true })) {
  if (!r.isDirectory()) continue;
  const f = new URL(`${runDir}/${r.name}/ops.jsonl.gz`, runs);
  for (const l of gunzipSync(readFileSync(f)).toString('utf8').split('\n')) {
    if (!l.startsWith('{')) continue;
    try {
      ops.push(JSON.parse(l) as Op);
    } catch {
      /* k6 noise */
    }
  }
}
const holds = ops.filter((o) => o.op === 'hold' && o.s === 201 && o.seat);
const blockOf = (o: Op) => o.seat!.split('/')[0]!;
const mumBlocks = new Set(holds.filter((o) => o.at < kill && o.rg === 'ap-south-1').map(blockOf));
const isMum = (o: Op) => mumBlocks.has(blockOf(o));
const first = (p: (o: Op) => boolean) =>
  holds.filter(p).reduce((m, o) => Math.min(m, o.at), Infinity);
const firstMumSeatBySurvivor = first((o) => o.at > kill && isMum(o) && o.rg === 'ap-south-2');
const firstMumSeatAfterHandBack = first(
  (o) => o.at > (handBackDone ?? restore) && o.rg === 'ap-south-1',
);
const lastBeforeKill = holds
  .filter((o) => o.at <= kill && isMum(o))
  .reduce((m, o) => Math.max(m, o.at), 0);
const finals = ops.filter((o) => o.op === 'final') as (Op & { state?: string })[];
const states: Record<string, number> = {};
for (const f of finals) states[f.state ?? 'NONE'] = (states[f.state ?? 'NONE'] ?? 0) + 1;

// Seats that BOTH regions put on hold after the fault (the fence/takeover overlap), and
// why refunded orders were refunded (read from the table: the client only sees the state).
const holdersBySeat = new Map<string, Set<string>>();
for (const o of holds)
  if (o.at > kill && o.rg) {
    const set = holdersBySeat.get(o.seat!) ?? new Set<string>();
    set.add(o.rg);
    holdersBySeat.set(o.seat!, set);
  }
const heldByBothAfterFault = [...holdersBySeat.values()].filter((x) => x.size > 1).length;
const ddb = makeDocClient({ region: 'ap-south-2' });
const refundReasons: Record<string, number> = {};
for (const f of finals.filter((x) => x.state === 'REFUNDED' || x.state === 'REFUND_REQUESTED')) {
  const id = (f as unknown as { order?: string }).order;
  if (!id) continue;
  const r = await ddb.send(
    new GetCommand({ TableName: TABLE_NAME, Key: { pk: `ORDER#${id}`, sk: 'META' } }),
  );
  const why = (r.Item?.refund_reason as string | undefined) ?? 'unknown';
  refundReasons[why] = (refundReasons[why] ?? 0) + 1;
}

const s = (t: number | undefined) =>
  t === undefined || !Number.isFinite(t) ? null : Math.round((t - kill) / 100) / 10;
const report = {
  name,
  run: runDir,
  secondsAfterKill: {
    lastMumbaiSeatSoldBeforeKill: s(lastBeforeKill),
    mumbaiFenceLapsed: s(fenceLapsed),
    hyderabadTookSlot: s(takenOver),
    firstMumbaiSeatSoldByHyderabad_RTO: s(firstMumSeatBySurvivor),
    route53MarkedMumbaiUnhealthy: s(r53Out),
    restore: s(restore),
    handBackDone: s(handBackDone),
    slotBackHome: s(slotHome),
    firstSaleByMumbaiAfterHandBack: s(firstMumSeatAfterHandBack),
  },
  mumbaiBlocks: mumBlocks.size,
  orders: states,
  refundReasons,
  seatsHeldByBothRegionsAfterFault: heldByBothAfterFault,
};
writeFileSync(new URL(`${name}-report.json`, here), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));

// ---- failover graph (SVG, no dependencies) ------------------------------------------
const BIN = 5_000;
const t0 = loadStart;
const t1 = Math.max(...holds.map((o) => o.at)) + BIN;
const nb = Math.ceil((t1 - t0) / BIN);
const series = {
  'Hyderabad seats, sold by Hyderabad': { c: '#2a78d6', p: (o: Op) => !isMum(o) },
  'Mumbai seats, sold by Mumbai': { c: '#e8873a', p: (o: Op) => isMum(o) && o.rg === 'ap-south-1' },
  'Mumbai seats, sold by Hyderabad (takeover)': {
    c: '#7d4fc2',
    p: (o: Op) => isMum(o) && o.rg === 'ap-south-2',
  },
};
const bins = Object.fromEntries(
  Object.entries(series).map(([k, v]) => {
    const b = new Array<number>(nb).fill(0);
    for (const o of holds) if (v.p(o)) b[Math.floor((o.at - t0) / BIN)]! += 1000 / BIN;
    return [k, b];
  }),
);
const W = 900;
const H = 380;
const L = 56;
const R = 20;
const T = 40;
const B = 70;
const maxY = Math.max(5, ...Object.values(bins).flat()) * 1.1;
const x = (t: number) => L + ((t - t0) / (t1 - t0)) * (W - L - R);
const y = (v: number) => T + (1 - v / maxY) * (H - T - B);
const parts: string[] = [];
parts.push(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" font-family="system-ui,sans-serif" font-size="12">`,
  `<rect width="${W}" height="${H}" fill="#fff"/>`,
  `<text x="${L}" y="22" font-size="15" font-weight="600">Region-kill drill (${name}): seats held per second, by who sold them</text>`,
);
for (let v = 0; v <= maxY; v += maxY > 20 ? 5 : 2) {
  parts.push(
    `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" stroke="#eee"/>`,
    `<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" fill="#666">${v}</text>`,
  );
}
for (let t = 0; t <= (t1 - t0) / 1000; t += 30)
  parts.push(
    `<text x="${x(t0 + t * 1000)}" y="${H - B + 18}" text-anchor="middle" fill="#666">${t}s</text>`,
  );
const shade = (a: number | undefined, b: number | undefined, fill: string) =>
  a && b
    ? `<rect x="${x(a)}" y="${T}" width="${x(b) - x(a)}" height="${H - T - B}" fill="${fill}"/>`
    : '';
parts.push(shade(kill, restore, '#fdecec'), shade(restore, slotHome ?? handBackDone, '#f3f0fa'));
Object.entries(series).forEach(([k, v], i) => {
  const b = bins[k]!;
  const pts = b.map((val, j) => `${x(t0 + j * BIN + BIN / 2).toFixed(1)},${y(val).toFixed(1)}`);
  parts.push(
    `<polyline fill="none" stroke="${v.c}" stroke-width="2.2" points="${pts.join(' ')}"/>`,
  );
  parts.push(
    `<rect x="${L + i * 290}" y="${H - 30}" width="14" height="4" fill="${v.c}"/>`,
    `<text x="${L + i * 290 + 20}" y="${H - 25}">${k}</text>`,
  );
});
const mark = (t: number | undefined, label: string, row: number) =>
  t
    ? `<line x1="${x(t)}" x2="${x(t)}" y1="${T}" y2="${H - B}" stroke="#333" stroke-dasharray="3 3"/>` +
      `<text x="${x(t) + 4}" y="${T + 12 + row * 14}" fill="#333">${label}</text>`
    : '';
parts.push(
  mark(kill, 'Mumbai killed', 0),
  mark(takenOver, `Hyderabad takes slot (+${s(takenOver)}s)`, 1),
  mark(restore, 'Mumbai restored (fenced)', 2),
  mark(slotHome ?? handBackDone, 'slot handed back', 3),
  `<text x="${L}" y="${H - 8}" fill="#888" font-size="11">Built from k6 client histories + 1 Hz watcher samples. Red: Mumbai down. Purple: hand-back.</text>`,
  '</svg>',
);
writeFileSync(new URL(`${name}-failover.svg`, here), parts.join('\n'));
console.log(`graph: chaos/results/${name}-failover.svg`);

// ---- replay for the showcase site (site/data/<name>.json): seats held per second -------
const nSec = Math.ceil((t1 - t0) / 1000);
const perSecond = (p: (o: Op) => boolean) => {
  const b = new Array<number>(nSec).fill(0);
  for (const o of holds) if (p(o)) b[Math.floor((o.at - t0) / 1000)]! += 1;
  return b;
};
const sec = (t: number | undefined) =>
  t === undefined || !Number.isFinite(t) ? null : Math.round((t - t0) / 100) / 10;
const replay = {
  name,
  run: runDir,
  note: 'Seats put on hold per second, from k6 client histories; event times from the 1 Hz watcher and the drill log. Seconds from load start.',
  seconds: nSec,
  series: {
    hydByHyd: perSecond((o) => !isMum(o)),
    mumByMum: perSecond((o) => isMum(o) && o.rg === 'ap-south-1'),
    mumByHyd: perSecond((o) => isMum(o) && o.rg === 'ap-south-2'),
  },
  events: {
    kill: sec(kill),
    mumbaiFenceLapsed: sec(fenceLapsed),
    hyderabadTookSlot: sec(takenOver),
    firstMumbaiSeatSoldByHyderabad: sec(firstMumSeatBySurvivor),
    restore: sec(restore),
    slotBackHome: sec(slotHome ?? handBackDone),
    firstSaleByMumbaiAfterHandBack: sec(firstMumSeatAfterHandBack),
    route53MarkedMumbaiUnhealthy: sec(r53Out),
  },
  orders: states,
  seatsHeldByBothRegionsAfterFault: heldByBothAfterFault,
};
writeFileSync(new URL(`${name}-replay.json`, here), JSON.stringify(replay));
console.log(`replay: chaos/results/${name}-replay.json`);
