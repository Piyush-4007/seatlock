/**
 * The B1-B4 benchmark table (Markdown) from the latest `bench-<design>-<i>` runs in results/:
 * median and range across runs, from each run's report.json (checker) and cost.json.
 *
 *   pnpm --filter @seatlock/loadtest exec tsx bench-report.ts > results/bench.md
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.join(path.dirname(fileURLToPath(import.meta.url)), 'results');
type J = Record<string, unknown>;
const get = (o: unknown, p: string): number | undefined => {
  let x: unknown = o;
  for (const k of p.split('.')) x = (x as J | undefined)?.[k];
  return typeof x === 'number' ? x : undefined;
};

const latest = new Map<string, string>();
for (const d of readdirSync(here).sort()) {
  const m = /-bench-(B[1-4])-(\d+)$/.exec(d);
  if (m && existsSync(path.join(here, d, 'report.json'))) latest.set(`${m[1]}-${m[2]}`, d);
}

const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor((s.length - 1) / 2)]! : NaN;
};
const fmt = (xs: (number | undefined)[], unit = '', scale = 1) => {
  const v = xs.filter((x): x is number => x !== undefined).map((x) => x / scale);
  if (!v.length) return 'n/a';
  const r = (x: number) =>
    Math.abs(x) >= 100 ? Math.round(x).toLocaleString('en-US') : x.toFixed(1);
  const lo = Math.min(...v);
  const hi = Math.max(...v);
  return lo === hi ? `${r(med(v))}${unit}` : `${r(med(v))}${unit} (${r(lo)}–${r(hi)})`;
};

const names: Record<string, string> = {
  B1: 'B1 single region (Mumbai)',
  B2: 'B2 naive active-active',
  B3: 'B3 DynamoDB MRSC (Mumbai + Singapore)',
  B4: 'B4 Seatlock escrow (Mumbai + Hyderabad)',
};
const rows: string[] = [
  '| Design | Runs | Tickets for 1,000 seats | Sold beyond capacity | Seat confirmed twice | Hold p50 / p99 | Time to ticket p50 / p99 | Peak holds/s | Cost / 1M bookings |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
];
for (const d of ['B1', 'B2', 'B3', 'B4']) {
  const runs = [...latest].filter(([k]) => k.startsWith(`${d}-`)).map(([, dir]) => dir);
  if (!runs.length) continue;
  const rep = runs.map(
    (r) => JSON.parse(readFileSync(path.join(here, r, 'report.json'), 'utf8')) as J,
  );
  const cost = runs.map((r) =>
    existsSync(path.join(here, r, 'cost.json'))
      ? (JSON.parse(readFileSync(path.join(here, r, 'cost.json'), 'utf8')) as J)
      : undefined,
  );
  const confirmed = rep.map((x) => get(x, 'funnel.confirmed'));
  const beyond = confirmed.map((c) => (c === undefined ? undefined : Math.max(0, c - 1000)));
  const twice = rep.map(
    (x) => ((x.violations as J | undefined)?.doubleSold as unknown[] | undefined)?.length ?? 0,
  );
  const hold = `${fmt(
    rep.map((x) => get(x, 'latencyMs.hold.p50')),
    ' ms',
  )} / ${fmt(
    rep.map((x) => get(x, 'latencyMs.hold.p99')),
    ' ms',
  )}`;
  const ttt = `${fmt(
    rep.map((x) => get(x, 'timeToTicketMs.p50')),
    ' s',
    1000,
  )} / ${fmt(
    rep.map((x) => get(x, 'timeToTicketMs.p99')),
    ' s',
    1000,
  )}`;
  const peak = fmt(rep.map((x) => get(x, 'load.holdsPeakPerS')));
  const usd = fmt(cost.map((c) => get(c, 'usdPer1MBookings.total')));
  rows.push(
    `| ${names[d]} | ${runs.length} | ${fmt(confirmed)} | ${fmt(beyond)} | ${Math.max(...twice) > 0 ? `yes (≥ ${Math.max(...twice)})` : 'no'} | ${hold} | ${ttt} | ${peak} | $${usd} |`,
  );
}
console.log(rows.join('\n'));
console.log(`\nRuns: ${[...latest.values()].join(', ')}`);
