/**
 * Two-region smoke test (Sprint 4).
 *   pnpm --filter @seatlock/loadtest exec tsx smoke-multiregion.ts --event <split event> --gw <gw>
 * The event must be created with --split (blocks owned by both regions) and armed.
 */
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({
  options: {
    event: { type: 'string' },
    gw: { type: 'string', default: 'https://gw.seatlock.link' },
    mum: { type: 'string', default: 'https://api-mum.seatlock.link' },
    hyd: { type: 'string', default: 'https://api-hyd.seatlock.link' },
    shared: { type: 'string', default: 'https://api.seatlock.link' },
    public: { type: 'string', default: 'https://tickets.seatlock.link/api' },
    blocks: { type: 'string', default: '4' },
  },
});
if (!v.event) throw new Error('--event required');
const results: { check: string; pass: boolean; detail: string }[] = [];
const ok = (check: string, pass: boolean, detail: string) => {
  results.push({ check, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${check}: ${detail}`);
};
const call = async (
  method: string,
  url: string,
  headers: Record<string, string> = {},
  body?: unknown,
) => {
  const r = await fetch(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* not json */
  }
  return {
    status: r.status,
    json,
    region: r.headers.get('x-seatlock-region'),
    fwd: r.headers.get('x-seatlock-forwarded-by'),
  };
};

// Health everywhere
for (const [name, url] of [
  ['mum', v.mum],
  ['hyd', v.hyd],
  ['shared', v.shared],
] as const) {
  const h = await call('GET', `${url}/health`);
  ok(
    `health ${name}`,
    h.status === 200,
    `${h.status} region=${h.json.region} fence=${JSON.stringify(h.json.fence)}`,
  );
}

// Find a block owned by each region (via the event page + trying holds is too noisy):
// buy through Mumbai, aiming at every block in turn until one is served by Hyderabad.
async function admit(base: string) {
  const j = await call('POST', `${base}/queue/join`, {}, { eventId: v.event });
  for (let i = 0; i < 30; i++) {
    const s = await call('GET', `${base}/queue/status`, {
      'x-queue-ticket': j.json.ticket as string,
    });
    if (s.json.state === 'ADMITTED') return s.json.admissionToken as string;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('not admitted');
}

async function journey(label: string, base: string, wantRegion: string) {
  for (let b = 1; b <= Number(v.blocks); b++) {
    const token = await admit(base);
    const A = { 'x-admission-token': token };
    const seat = {
      block: `B${String(b).padStart(3, '0')}`,
      seat: `S0${10 + Math.floor(Math.random() * 40)}`,
    };
    const h = await call(
      'POST',
      `${base}/holds`,
      {
        ...A,
        'idempotency-key': `smk-${b}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      },
      { eventId: v.event, seats: [seat] },
    );
    if (h.status !== 201 || h.region !== wantRegion) {
      console.log(
        `   (${label}) ${seat.block}/${seat.seat}: ${h.status} region=${h.region} ${JSON.stringify(h.json).slice(0, 120)}`,
      );
      continue;
    }
    ok(
      `${label}: hold of a ${wantRegion}-owned seat`,
      true,
      `${seat.block}/${seat.seat} served by ${h.region}${h.fwd ? ` (forwarded by ${h.fwd})` : ''}`,
    );
    const o = await call('POST', `${base}/orders`, A, { holdId: h.json.holdId });
    ok(
      `${label}: order runs in the hold's region`,
      o.status === 201 && o.region === wantRegion,
      `${o.status} region=${o.region} fwd=${o.fwd}`,
    );
    const p = await call(
      'POST',
      `${v.gw}/v1/intents/${o.json.intentId}/pay`,
      {},
      { clientSecret: o.json.clientSecret },
    );
    ok(`${label}: pay`, p.status === 200, `${p.status}`);
    let st = '';
    let region: string | null = null;
    for (let i = 0; i < 40 && st !== 'CONFIRMED'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      const g = await call('GET', `${base}/orders/${o.json.orderId}`, A);
      st = g.json.state as string;
      region = g.region;
    }
    ok(
      `${label}: ticket CONFIRMED (replicated to the other region first)`,
      st === 'CONFIRMED',
      `${st} via ${region}`,
    );
    return;
  }
  ok(`${label}: found a ${wantRegion}-owned seat`, false, 'no block served by that region');
}

await journey('via Mumbai, Hyderabad seat (forwarded)', v.mum, 'ap-south-2');
await journey('via Hyderabad, Mumbai seat (forwarded)', v.hyd, 'ap-south-1');
await journey('via CloudFront tickets.seatlock.link', v.public, 'ap-south-1');

const failed = results.filter((x) => !x.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed }));
process.exit(failed ? 1 : 0);
