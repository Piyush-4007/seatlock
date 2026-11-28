/**
 * Failover timeline for a region-kill drill: once a second, record what the witness,
 * both fences, both /health endpoints and Route 53 say. One JSON line per sample in
 * chaos/results/<name>.jsonl; the drill report and failover graph are built from it.
 *
 *   pnpm --filter @seatlock/chaos watch-failover --name drill1 --seconds 600
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import {
  GetHealthCheckStatusCommand,
  ListHealthChecksCommand,
  Route53Client,
} from '@aws-sdk/client-route-53';
import { GetCommand } from '@aws-sdk/lib-dynamodb';
import { makeDocClient } from '@seatlock/shared/ddb';
import { TABLE_NAME } from '@seatlock/shared/table';

const { values } = parseArgs({
  options: {
    name: { type: 'string', default: `drill-${Date.now().toString(36)}` },
    seconds: { type: 'string', default: '600' },
    slot: { type: 'string', default: 'ap-south-1' },
  },
});
const REGIONS = ['ap-south-1', 'ap-south-2'] as const;
const slot = values.slot!;
const out = new URL(`./results/${values.name}.jsonl`, import.meta.url);
mkdirSync(new URL('./results/', import.meta.url), { recursive: true });

const witness = makeDocClient({ region: 'ap-southeast-1' });
const tables = Object.fromEntries(REGIONS.map((r) => [r, makeDocClient({ region: r })]));
const r53 = new Route53Client({ region: 'us-east-1' });

const hcIds: Record<string, string> = {};
for (const hc of (await r53.send(new ListHealthChecksCommand({}))).HealthChecks ?? []) {
  const fqdn = hc.HealthCheckConfig?.FullyQualifiedDomainName ?? '';
  const m = /^api-(mum|hyd)\./.exec(fqdn);
  if (m) hcIds[m[1]!] = hc.Id!;
}

const safe = async <T>(f: () => Promise<T>): Promise<T | { err: string }> => {
  try {
    return await f();
  } catch (e) {
    return { err: String(e).slice(0, 120) };
  }
};

async function health(label: string) {
  const t = Date.now();
  try {
    const r = await fetch(`https://api-${label}.seatlock.link/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    return { s: r.status, ms: Date.now() - t };
  } catch {
    return { s: 0, ms: Date.now() - t };
  }
}

/** Route 53 checkers vote from ~16 locations; report how many currently see it healthy. */
async function r53Healthy(label: string) {
  const id = hcIds[label];
  if (!id) return null;
  const r = await r53.send(new GetHealthCheckStatusCommand({ HealthCheckId: id }));
  const obs = r.HealthCheckObservations ?? [];
  const ok = obs.filter((o) => o.StatusReport?.Status?.startsWith('Success')).length;
  return `${ok}/${obs.length}`;
}

const end = Date.now() + Number(values.seconds) * 1000;
let n = 0;
while (Date.now() < end) {
  const tick = Date.now();
  const [lease, fences, hMum, hHyd, rMum, rHyd] = await Promise.all([
    safe(async () => {
      const r = await witness.send(
        new GetCommand({
          TableName: 'seatlock-witness',
          Key: { pk: `LEASE#${slot}` },
          ConsistentRead: true,
        }),
      );
      return { holder: r.Item?.holder, epoch: r.Item?.epoch };
    }),
    // Read each fence from the Hyderabad replica: Mumbai's own table may be unreachable
    // to it, but replication into Hyderabad keeps going.
    Promise.all(
      REGIONS.map((r) =>
        safe(async () => {
          const it = await tables['ap-south-2']!.send(
            new GetCommand({ TableName: TABLE_NAME, Key: { pk: `FENCE#${r}`, sk: 'META' } }),
          );
          const v = (it.Item?.valid_until as number | undefined) ?? 0;
          return { status: it.Item?.status, leftMs: Math.max(-1, v - tick) };
        }),
      ),
    ),
    health('mum'),
    health('hyd'),
    safe(() => r53Healthy('mum')),
    safe(() => r53Healthy('hyd')),
  ]);
  const line = {
    at: tick,
    lease,
    fence: { mum: fences[0], hyd: fences[1] },
    health: { mum: hMum, hyd: hHyd },
    r53: { mum: rMum, hyd: rHyd },
  };
  appendFileSync(out, JSON.stringify(line) + '\n');
  if (n++ % 10 === 0) console.log(JSON.stringify({ t: new Date(tick).toISOString(), ...line }));
  await new Promise((res) => setTimeout(res, Math.max(0, 1_000 - (Date.now() - tick))));
}
console.log(`timeline: ${out.pathname}`);
