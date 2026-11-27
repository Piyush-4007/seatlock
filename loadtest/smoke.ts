/**
 * End-to-end smoke test through the public edge (CloudFront), one buyer:
 *   pnpm --filter @seatlock/loadtest exec tsx smoke.ts --base https://<cf>/api --gw <gw> --event <id>
 */
import { parseArgs } from 'node:util';

const { values: v } = parseArgs({
  options: { base: { type: 'string' }, gw: { type: 'string' }, event: { type: 'string' } },
});
if (!v.base || !v.gw || !v.event) throw new Error('--base --gw --event required');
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
  return { status: r.status, json, headers: r.headers };
};

// Edge behaviour
let r = await call(
  'POST',
  `${v.base}/holds`,
  {},
  { eventId: v.event, seats: [{ block: 'B001', seat: 'S001' }] },
);
ok(
  'edge rejects booking without token',
  r.status === 401 && (r.json.error as { edge?: boolean })?.edge === true,
  `${r.status} ${JSON.stringify(r.json)}`,
);
r = await call(
  'POST',
  `${v.base}/holds`,
  { 'x-admission-token': 'a.ev.u.9999999999.n.' + '0'.repeat(64) },
  {},
);
ok('edge rejects forged token', r.status === 401, `${r.status}`);
r = await call('GET', v.base.replace(/\/api$/, '/admin'));
ok('edge 404s non-/api paths', r.status === 404, `${r.status}`);

// Edge cache on the event page
const e1 = await call('GET', `${v.base}/events/${v.event}`);
const e2 = await call('GET', `${v.base}/events/${v.event}`);
ok('event page served', e1.status === 200, JSON.stringify(e1.json));
ok(
  'event page cached at the edge',
  /Hit/i.test(e2.headers.get('x-cache') ?? ''),
  `2nd request x-cache=${e2.headers.get('x-cache')}`,
);

// Buyer journey
const j = await call('POST', `${v.base}/queue/join`, {}, { eventId: v.event });
ok('join', j.status === 201, `position ${j.json.position}`);
let s = await call('GET', `${v.base}/queue/status`, { 'x-queue-ticket': j.json.ticket as string });
for (let i = 0; i < 30 && s.json.state !== 'ADMITTED'; i++) {
  await new Promise((res) => setTimeout(res, 1000));
  s = await call('GET', `${v.base}/queue/status`, { 'x-queue-ticket': j.json.ticket as string });
}
ok('admitted', s.json.state === 'ADMITTED', `${s.json.state}`);
const A = { 'x-admission-token': s.json.admissionToken as string };
const seat = { block: 'B001', seat: `S00${1 + Math.floor(Math.random() * 9)}` };
const h = await call(
  'POST',
  `${v.base}/holds`,
  { ...A, 'idempotency-key': `smoke-${Date.now()}` },
  { eventId: v.event, seats: [seat] },
);
ok(
  'hold through the edge',
  h.status === 201,
  `${h.status} ${h.json.holdId ?? JSON.stringify(h.json)}`,
);
const h2 = await call(
  'POST',
  `${v.base}/holds`,
  { ...A, 'idempotency-key': `smoke2-${Date.now()}` },
  { eventId: v.event, seats: [{ block: 'B002', seat: 'S001' }] },
);
ok(
  'second hold with the same admission refused',
  h2.status === 409 && (h2.json.error as { code?: string })?.code === 'ADMISSION_ALREADY_USED',
  `${h2.status} ${(h2.json.error as { code?: string })?.code}`,
);
const o = await call('POST', `${v.base}/orders`, A, { holdId: h.json.holdId });
ok('order', o.status === 201, `${o.status} ${o.json.orderId}`);
const p = await call(
  'POST',
  `${v.gw}/v1/intents/${o.json.intentId}/pay`,
  {},
  { clientSecret: o.json.clientSecret },
);
ok('pay at gateway', p.status === 200, `${p.status} ${p.json.status}`);
let st = '';
for (let i = 0; i < 30 && st !== 'CONFIRMED'; i++) {
  await new Promise((res) => setTimeout(res, 1000));
  st = (await call('GET', `${v.base}/orders/${o.json.orderId}`, A)).json.state as string;
}
ok('ticket issued (CONFIRMED)', st === 'CONFIRMED', st);

const failed = results.filter((x) => !x.pass).length;
console.log(JSON.stringify({ passed: results.length - failed, failed }));
process.exit(failed ? 1 : 0);
