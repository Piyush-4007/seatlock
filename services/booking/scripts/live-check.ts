/**
 * Sprint 1 "done when" checks against the DEPLOYED API (not a mock):
 *   1. POST /holds retried 5x with one Idempotency-Key -> exactly one hold, 4 replays
 *   2. A second buyer can't take the held seat
 *   3. The unpaid hold is released by the sweeper within T + 70 s (G5)
 *
 *   pnpm --filter @seatlock/booking exec tsx scripts/live-check.ts --api <url> --event <id>
 * The event must exist (create-event) and be owned by the API's region.
 */
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { joinAndAdmit } from './admit.js';

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    event: { type: 'string' },
    block: { type: 'string', default: 'B001' },
    seat: { type: 'string', default: 'S001' },
    'ttl-seconds': { type: 'string', default: '300' },
    'slack-seconds': { type: 'string', default: '70' },
  },
});
if (!values.api || !values.event) throw new Error('--api and --event are required');
const api = values.api.replace(/\/$/, '');
const ttlMs = Number(values['ttl-seconds']) * 1000;
const slackMs = Number(values['slack-seconds']) * 1000;

type Json = Record<string, unknown>;
const tokens = new Map<string, string>();
/** `buyer` is a local label; each label gets its own pass through the waiting room. */
async function tokenFor(buyer: string): Promise<string> {
  if (!tokens.has(buyer)) tokens.set(buyer, (await joinAndAdmit(api, values.event!)).token);
  return tokens.get(buyer)!;
}
async function call(method: string, path: string, buyer: string, body?: unknown, idem?: string) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(path === '/health' ? {} : { 'x-admission-token': await tokenFor(buyer) }),
      ...(idem ? { 'idempotency-key': idem } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: res.status,
    replay: res.headers.get('idempotent-replay') === 'true',
    body: (await res.json()) as Json,
  };
}

const results: { check: string; pass: boolean; detail: string }[] = [];
const record = (check: string, pass: boolean, detail: string) => {
  results.push({ check, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${check}: ${detail}`);
};

const health = await call('GET', '/health', 'checker');
record('health', health.status === 200, JSON.stringify(health.body));

// 1. Idempotent retries
const buyer = `live-${Date.now().toString(36)}`;
const key = `k-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
const body = { eventId: values.event, seats: [{ block: values.block, seat: values.seat }] };
const tries = [];
for (let i = 0; i < 5; i++) tries.push(await call('POST', '/holds', buyer, body, key));
const ids = new Set(tries.map((t) => t.body.holdId));
record(
  'idempotent POST /holds x5',
  tries[0]!.status === 201 && ids.size === 1 && tries.slice(1).every((t) => t.replay),
  `statuses=${tries.map((t) => t.status).join(',')} holdIds=${[...ids].join(',')} replays=${tries.filter((t) => t.replay).length}`,
);
const holdId = tries[0]!.body.holdId as string;
const expiresAt = Date.parse(tries[0]!.body.expiresAt as string);

// 2. Seat is really taken
const rival = await call(
  'POST',
  '/holds',
  `${buyer}-rival`,
  body,
  `k-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
);
record(
  'second buyer blocked',
  rival.status === 409,
  `${rival.status} ${JSON.stringify(rival.body)}`,
);

// 3. Expiry (G5)
console.log(
  `waiting for expiry at ${new Date(expiresAt).toISOString()} (+ up to ${slackMs / 1000}s for the sweeper)...`,
);
const deadline = expiresAt + slackMs;
let released: Json | undefined;
while (Date.now() < deadline + 30_000) {
  await new Promise((r) =>
    setTimeout(r, Date.now() < expiresAt ? Math.min(30_000, expiresAt - Date.now() + 1000) : 5_000),
  );
  const g = await call('GET', `/holds/${holdId}`, buyer);
  if (g.body.status === 'RELEASED') {
    released = g.body;
    break;
  }
}
if (!released) {
  record(
    'G5 hold expiry',
    false,
    `still not released ${(Date.now() - expiresAt) / 1000}s after expiry`,
  );
} else {
  const lagMs = Date.parse(released.releasedAt as string) - expiresAt;
  record(
    'G5 hold expiry',
    released.releasedReason === 'EXPIRED' && lagMs <= slackMs,
    `released ${lagMs / 1000}s after expiry (budget ${slackMs / 1000}s, TTL ${ttlMs / 1000}s)`,
  );
  const after = await call(
    'POST',
    '/holds',
    `${buyer}-after`,
    body,
    `k-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
  );
  record('seat holdable again after expiry', after.status === 201, `${after.status}`);
  if (after.status === 201)
    await call('DELETE', `/holds/${after.body.holdId as string}`, `${buyer}-after`);
}

const failed = results.filter((r) => !r.pass).length;
console.log(
  JSON.stringify({ summary: { passed: results.length - failed, failed }, results }, null, 2),
);
process.exit(failed ? 1 : 0);
