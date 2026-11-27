/**
 * Sprint 2 "done when": N real bookings against the DEPLOYED system with the mock
 * gateway in chaos mode, then check G3 (no double charge) and G4 (no lost money).
 *
 *   . .\scripts\aws-env.ps1      (repo root)
 *   pnpm --filter @seatlock/mock-gateway faults --url <gw> --preset chaos
 *   pnpm --filter @seatlock/booking exec tsx scripts/fault-run.ts --api <api> --gateway <gw> --event <id> --n 1000
 *
 * Buyer mix: ~10% abandon (never pay), ~10% double-click pay; declines and 504s are retried
 * like a real client would. Every request is retried on 429/5xx with the SAME idempotency key.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { QueryCommand } from '@aws-sdk/lib-dynamodb';
import { writeFileSync, mkdirSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { makeDocClient } from '@seatlock/shared/ddb';
import { seatPk } from '@seatlock/shared/keys';
import { gatewayKeys } from '@seatlock/shared/secrets';
import { joinAndAdmit } from './admit.js';

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    gateway: { type: 'string' },
    event: { type: 'string' },
    n: { type: 'string', default: '1000' },
    concurrency: { type: 'string', default: '6' },
    'block-size': { type: 'string', default: '50' },
    'abandon-rate': { type: 'string', default: '0.1' },
    'double-click-rate': { type: 'string', default: '0.1' },
    region: { type: 'string', default: 'ap-south-1' },
    'deadline-minutes': { type: 'string', default: '20' },
  },
});
if (!values.api || !values.gateway || !values.event)
  throw new Error('--api, --gateway, --event required');
const API = values.api.replace(/\/$/, '');
const GW = values.gateway.replace(/\/$/, '');
const N = Number(values.n);
const BLOCK = Number(values['block-size']);
const label = values.region === 'ap-south-1' ? 'mum' : 'hyd';
const runId = `fr${Date.now().toString(36)}`;
const t0 = Date.now();
const log = (msg: string, extra: Record<string, unknown> = {}) =>
  console.log(JSON.stringify({ t: Math.round((Date.now() - t0) / 1000), msg, ...extra }));

const stats = { requests: 0, retries: 0, status: {} as Record<string, number> };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function http(
  url: string,
  init: RequestInit,
  retryOn: (s: number, body: Record<string, unknown>) => boolean,
) {
  for (let attempt = 0; ; attempt++) {
    stats.requests++;
    let status = 0;
    let body: Record<string, unknown> = {};
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
      status = res.status;
      body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    } catch {
      status = 599; // network / timeout
    }
    stats.status[status] = (stats.status[status] ?? 0) + 1;
    if (!retryOn(status, body) || attempt >= 8) return { status, body };
    stats.retries++;
    await sleep(Math.min(8_000, 250 * 2 ** attempt) * (0.5 + Math.random()));
  }
}
const transient = (s: number, b: Record<string, unknown>) =>
  s === 429 ||
  s >= 500 ||
  (s === 409 &&
    ['CONFLICT', 'REQUEST_IN_PROGRESS'].includes((b.error as { code?: string })?.code ?? ''));

interface Booking {
  i: number;
  buyer: string;
  token?: string;
  block: string;
  seat: string;
  behaviour: 'pay' | 'abandon' | 'doubleClick';
  holdId?: string;
  orderId?: string;
  intentId?: string;
  payResults: number[];
  finalState?: string;
  error?: string;
}

const bookings: Booking[] = Array.from({ length: N }, (_, i) => {
  const r = Math.random();
  const abandon = Number(values['abandon-rate']);
  const dbl = Number(values['double-click-rate']);
  return {
    i,
    buyer: `${runId}b${i}`,
    block: `B${String(Math.floor(i / BLOCK) + 1).padStart(3, '0')}`,
    seat: `S${String((i % BLOCK) + 1).padStart(3, '0')}`,
    behaviour: r < abandon ? 'abandon' : r < abandon + dbl ? 'doubleClick' : 'pay',
    payResults: [],
  };
});

async function book(b: Booking) {
  const adm = await joinAndAdmit(API, values.event!);
  b.buyer = adm.buyerId;
  b.token = adm.token;
  const headers = { 'content-type': 'application/json', 'x-admission-token': adm.token };
  const hold = await http(
    `${API}/holds`,
    {
      method: 'POST',
      headers: { ...headers, 'idempotency-key': `${runId}-hold-${b.i}` },
      body: JSON.stringify({ eventId: values.event, seats: [{ block: b.block, seat: b.seat }] }),
    },
    transient,
  );
  if (hold.status !== 201)
    return void (b.error = `hold ${hold.status} ${JSON.stringify(hold.body).slice(0, 120)}`);
  b.holdId = hold.body.holdId as string;
  const order = await http(
    `${API}/orders`,
    { method: 'POST', headers, body: JSON.stringify({ holdId: b.holdId }) },
    transient,
  );
  if (order.status !== 201)
    return void (b.error = `order ${order.status} ${JSON.stringify(order.body).slice(0, 120)}`);
  b.orderId = order.body.orderId as string;
  b.intentId = order.body.intentId as string;
  if (b.behaviour === 'abandon') return;
  const pay = () =>
    http(
      `${GW}/v1/intents/${b.intentId}/pay`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientSecret: order.body.clientSecret }),
      },
      (s, body) => transient(s, body) || s === 402, // a declined card: the buyer tries again
    );
  const results = b.behaviour === 'doubleClick' ? await Promise.all([pay(), pay()]) : [await pay()];
  b.payResults = results.map((r) => r.status);
}

// ---- 1. book -----------------------------------------------------------------
log('booking', {
  n: N,
  runId,
  behaviours: {
    pay: bookings.filter((b) => b.behaviour === 'pay').length,
    abandon: bookings.filter((b) => b.behaviour === 'abandon').length,
    doubleClick: bookings.filter((b) => b.behaviour === 'doubleClick').length,
  },
});
let next = 0;
await Promise.all(
  Array.from({ length: Number(values.concurrency) }, async () => {
    while (next < N) {
      const b = bookings[next++]!;
      try {
        await book(b);
      } catch (err) {
        b.error = String(err);
      }
      if (b.i % 100 === 0) log('progress', { done: b.i, ...stats });
    }
  }),
);
log('booking phase done', { errors: bookings.filter((b) => b.error).length, ...stats });

// ---- 2. wait until every order is terminal -----------------------------------
const terminal = new Set(['CONFIRMED', 'REFUNDED', 'EXPIRED']);
const deadline = Date.now() + Number(values['deadline-minutes']) * 60_000;
for (;;) {
  const pending = bookings.filter((b) => b.orderId && !terminal.has(b.finalState ?? ''));
  if (pending.length === 0 || Date.now() > deadline) break;
  for (const b of pending) {
    const r = await http(
      `${API}/orders/${b.orderId}`,
      { headers: { 'x-admission-token': b.token! } },
      transient,
    );
    b.finalState = r.body.state as string;
  }
  const by: Record<string, number> = {};
  for (const b of bookings)
    by[b.finalState ?? (b.error ? 'ERROR' : 'NONE')] =
      (by[b.finalState ?? (b.error ? 'ERROR' : 'NONE')] ?? 0) + 1;
  log('waiting for terminal states', {
    pending: bookings.filter((b) => b.orderId && !terminal.has(b.finalState ?? '')).length,
    by,
  });
  if (bookings.some((b) => b.orderId && !terminal.has(b.finalState ?? ''))) await sleep(30_000);
}

// ---- 3. reconciler (report-only, grace 0) -------------------------------------
const lambda = new LambdaClient({ region: values.region });
const invokeRecon = async (remediate: boolean) => {
  const out = await lambda.send(
    new InvokeCommand({
      FunctionName: `seatlock-${label}-reconciler`,
      Payload: Buffer.from(
        JSON.stringify({ fromMs: t0 - 60_000, toMs: Date.now(), graceMs: 0, remediate }),
      ),
    }),
  );
  return JSON.parse(Buffer.from(out.Payload!).toString()) as {
    captured: number;
    confirmedWithTicket: number;
    refunded: number;
    inFlight: number;
    orphans: unknown[];
    doubleCharges: unknown[];
    remediated: unknown[];
  };
};
const recon = await invokeRecon(false);
log('reconciler (report only)', {
  ...recon,
  orphans: recon.orphans.length,
  doubleCharges: recon.doubleCharges.length,
  remediated: recon.remediated.length,
});

// ---- 4. cross-check: gateway captures vs orders vs seats ----------------------
const { apiKey } = await gatewayKeys('seatlock/mockgw');
const pays = (await (
  await fetch(`${GW}/v1/payments?from=${t0 - 60_000}&to=${Date.now()}`, {
    headers: { 'x-api-key': apiKey },
  })
).json()) as {
  payments: { id: string; orderId: string; status: string }[];
};
const mine = new Map(bookings.filter((b) => b.orderId).map((b) => [b.orderId!, b]));
const myPays = pays.payments.filter((p) => mine.has(p.orderId));
const capturesPerOrder = new Map<string, number>();
for (const p of myPays)
  if (p.status === 'CAPTURED' || p.status === 'REFUNDED')
    capturesPerOrder.set(p.orderId, (capturesPerOrder.get(p.orderId) ?? 0) + 1);
const kept = myPays.filter((p) => p.status === 'CAPTURED');

const ddb = makeDocClient({ region: values.region });
let soldSeats = 0;
for (const block of new Set(bookings.map((b) => b.block))) {
  const r = await ddb.send(
    new QueryCommand({
      TableName: 'seatlock',
      KeyConditionExpression: 'pk = :pk',
      ExpressionAttributeValues: { ':pk': seatPk(values.event!, block) },
      ConsistentRead: true,
    }),
  );
  soldSeats += (r.Items ?? []).filter((it) => it.status === 'SOLD').length;
}

const by: Record<string, number> = {};
for (const b of bookings)
  by[b.finalState ?? (b.error ? 'ERROR' : 'NONE')] =
    (by[b.finalState ?? (b.error ? 'ERROR' : 'NONE')] ?? 0) + 1;
const confirmed = bookings.filter((b) => b.finalState === 'CONFIRMED').length;
const checks = {
  G3_noOrderCapturedTwice: [...capturesPerOrder.values()].every((c) => c <= 1),
  G3_reconcilerDoubleCharges0: recon.doubleCharges.length === 0,
  G4_reconcilerOrphans0: recon.orphans.length === 0,
  G4_everyCaptureTicketedOrRefunded:
    kept.every((p) => mine.get(p.orderId)!.finalState === 'CONFIRMED') &&
    myPays
      .filter((p) => p.status === 'REFUNDED')
      .every((p) => mine.get(p.orderId)!.finalState === 'REFUNDED'),
  seatsSoldEqualsConfirmed: soldSeats === confirmed,
  confirmedEqualsKeptCaptures: confirmed === kept.length,
  allOrdersTerminal: bookings.every((b) => !b.orderId || terminal.has(b.finalState ?? '')),
};
const summary = {
  runId,
  event: values.event,
  n: N,
  durationS: Math.round((Date.now() - t0) / 1000),
  finalStates: by,
  gateway: {
    intents: myPays.length,
    keptCaptures: kept.length,
    refunded: myPays.filter((p) => p.status === 'REFUNDED').length,
    maxCapturesPerOrder: Math.max(0, ...capturesPerOrder.values()),
  },
  soldSeats,
  reconciler: {
    captured: recon.captured,
    confirmedWithTicket: recon.confirmedWithTicket,
    refunded: recon.refunded,
    orphans: recon.orphans.length,
    doubleCharges: recon.doubleCharges.length,
  },
  http: stats,
  bookingErrors: bookings
    .filter((b) => b.error)
    .slice(0, 10)
    .map((b) => ({ i: b.i, error: b.error })),
  checks,
  pass: Object.values(checks).every(Boolean),
};
mkdirSync('fault-run-results', { recursive: true });
writeFileSync(`fault-run-results/${runId}.json`, JSON.stringify({ summary, bookings }, null, 2));
console.log(JSON.stringify(summary, null, 2));
process.exit(summary.pass ? 0 : 1);
