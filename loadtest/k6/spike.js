// Seatlock spike test (k6 v2). Two scenarios run together on every load runner:
//  - joiners: a flood of queue joins only (the waiting-room hot path)
//  - buyers:  full journeys: join -> wait -> event page -> hold -> order -> pay -> ticket
// Every operation is logged as one JSON line (console -> --console-output file) so the
// history checker can verify G1/G2 from what clients were actually told.
import http from 'k6/http';
import { sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';

const E = __ENV;
// One base URL, or several (comma-separated): each VU sticks to one, so a storm can
// pin half the buyers to Mumbai and half to Hyderabad (they race for the same seats).
const BASES = (E.BASES || E.BASE).split(',');
const GW = E.GW; // mock gateway (buyers pay there directly, like a checkout page)
const EVENT = E.EVENT;
// Pure joiners flood a separate event's queue, so they don't push real buyers back in line.
const JOIN_EVENT = E.JOIN_EVENT || E.EVENT;
const BLOCKS = Number(E.BLOCKS);
const BLOCK_SIZE = Number(E.BLOCK_SIZE);
const RUNNER = E.RUNNER || 'r0';
// SEATED: pick specific seats; GA: ask for any 1 place (forwarded when the region's share is gone).
const MODE = E.MODE || 'SEATED';
const RAMP = E.RAMP || '10s';
const HOLD_FOR = E.HOLD_FOR || '20s';
const JOIN_RATE = Number(E.JOIN_RATE || 0);
const BUYER_RATE = Number(E.BUYER_RATE || 0);
// FAILOVER=1: a client that gets no answer or a 5xx (other than BUSY) from its region
// switches to the next base, like an app falling back to the other regional endpoint.
const FAILOVER = E.FAILOVER === '1';

const opMs = new Trend('op_ms', true);
const outcomes = new Counter('outcomes');

const scenarios = {};
if (JOIN_RATE > 0) {
  scenarios.joiners = {
    executor: 'ramping-arrival-rate',
    exec: 'joiner',
    startRate: 0,
    timeUnit: '1s',
    preAllocatedVUs: 200,
    maxVUs: 3000,
    stages: [
      { target: JOIN_RATE, duration: RAMP },
      { target: JOIN_RATE, duration: HOLD_FOR },
    ],
  };
}
if (BUYER_RATE > 0) {
  scenarios.buyers = {
    executor: 'ramping-arrival-rate',
    exec: 'buyer',
    // Journeys include queue waiting and ticket polling; never cut them off mid-way.
    gracefulStop: '300s',
    startRate: 0,
    timeUnit: '1s',
    preAllocatedVUs: 500,
    maxVUs: 8000,
    stages: [
      { target: BUYER_RATE, duration: RAMP },
      { target: BUYER_RATE, duration: HOLD_FOR },
    ],
  };
}
export const options = {
  scenarios,
  discardResponseBodies: false,
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max', 'count'],
  insecureSkipTLSVerify: false,
};

const J = { 'content-type': 'application/json' };
let pref = __VU % BASES.length; // per VU (each VU has its own JS runtime)
const base = () => BASES[pref];

function code(r) {
  try {
    return r.json('error.code');
  } catch {
    return undefined;
  }
}

function rec(op, r, extra) {
  const c = r.status >= 400 ? code(r) : undefined;
  opMs.add(r.timings.duration, { op: op });
  outcomes.add(1, { op: op, s: String(r.status) });
  console.log(
    JSON.stringify(
      Object.assign(
        {
          op: op,
          s: r.status,
          c: c,
          ms: Math.round(r.timings.duration),
          at: Date.now(),
          run: RUNNER,
          rg: r.headers['X-Seatlock-Region'],
          via: base(),
        },
        extra,
      ),
    ),
  );
}

// 429/5xx/network: back off and retry the SAME request (same idempotency key).
function withRetry(fn, tries) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = fn();
    if (r.status !== 0 && r.status !== 429 && r.status < 500) return r;
    if (
      FAILOVER &&
      BASES.length > 1 &&
      (r.status === 0 || (r.status >= 500 && code(r) !== 'BUSY'))
    ) {
      outcomes.add(1, { op: 'failover', s: String(r.status) });
      console.log(
        JSON.stringify({
          op: 'failover',
          s: r.status,
          c: code(r),
          ms: Math.round(r.timings.duration),
          at: Date.now(),
          run: RUNNER,
          via: base(),
        }),
      );
      pref = (pref + 1) % BASES.length;
    }
    sleep(Math.min(4, 0.2 * Math.pow(2, i)) * (0.5 + Math.random()));
  }
  return r;
}

export function joiner() {
  const r = withRetry(
    () =>
      http.post(`${base()}/queue/join`, JSON.stringify({ eventId: JOIN_EVENT }), {
        headers: J,
        tags: { op: 'join' },
      }),
    3,
  );
  rec('join_only', r, {});
}

export function buyer() {
  const t0 = Date.now();
  let r = withRetry(
    () =>
      http.post(`${base()}/queue/join`, JSON.stringify({ eventId: EVENT }), {
        headers: J,
        tags: { op: 'join' },
      }),
    4,
  );
  if (r.status !== 201) return rec('join', r, {});
  const ticket = r.json('ticket');
  const position = r.json('position');
  const buyer = r.json('buyerId');
  rec('join', r, { b: buyer, pos: position });

  let token;
  for (let i = 0; i < 240 && !token; i++) {
    r = withRetry(
      () =>
        http.get(`${base()}/queue/status`, {
          headers: { 'x-queue-ticket': ticket },
          tags: { op: 'status' },
        }),
      3,
    );
    if (r.status === 200 && r.json('state') === 'ADMITTED') token = r.json('admissionToken');
    else sleep(1);
  }
  rec('admitted', r, { b: buyer, pos: position, waitMs: Date.now() - t0, ok: !!token });
  if (!token) return;
  const A = { 'content-type': 'application/json', 'x-admission-token': token };

  rec('event', http.get(`${base()}/events/${EVENT}`, { tags: { op: 'event' } }), { b: buyer });

  let hold;
  if (MODE === 'GA') {
    r = withRetry(
      () =>
        http.post(`${base()}/holds`, JSON.stringify({ eventId: EVENT, quantity: 1 }), {
          headers: Object.assign({ 'idempotency-key': `${buyer}-ga` }, A),
          tags: { op: 'hold' },
        }),
      4,
    );
    rec('hold', r, { b: buyer, seat: 'GA' });
    if (r.status === 201) hold = r.json();
  } else {
    for (let a = 0; a < 8 && !hold; a++) {
      const block = 'B' + String(1 + Math.floor(Math.random() * BLOCKS)).padStart(3, '0');
      const seat = 'S' + String(1 + Math.floor(Math.random() * BLOCK_SIZE)).padStart(3, '0');
      const idem = `${buyer}-h${a}`;
      r = withRetry(
        () =>
          http.post(
            `${base()}/holds`,
            JSON.stringify({ eventId: EVENT, seats: [{ block: block, seat: seat }] }),
            {
              headers: Object.assign({ 'idempotency-key': idem }, A),
              tags: { op: 'hold' },
            },
          ),
        4,
      );
      rec('hold', r, { b: buyer, seat: `${block}/${seat}`, attempt: a });
      if (r.status === 201) hold = r.json();
      else if (code(r) !== 'SEAT_UNAVAILABLE') break;
    }
  }
  if (!hold) return;

  r = withRetry(
    () =>
      http.post(`${base()}/orders`, JSON.stringify({ holdId: hold.holdId }), {
        headers: A,
        tags: { op: 'order' },
      }),
    5,
  );
  rec('order', r, { b: buyer, hold: hold.holdId });
  if (r.status !== 201) return;
  const orderId = r.json('orderId');
  const intentId = r.json('intentId');
  const clientSecret = r.json('clientSecret');

  r = withRetry(
    () =>
      http.post(
        `${GW}/v1/intents/${intentId}/pay`,
        JSON.stringify({ clientSecret: clientSecret }),
        { headers: J, tags: { op: 'pay' } },
      ),
    6,
  );
  rec('pay', r, { b: buyer, order: orderId });

  let state;
  for (let i = 0; i < 90; i++) {
    sleep(2);
    r = withRetry(
      () => http.get(`${base()}/orders/${orderId}`, { headers: A, tags: { op: 'order_status' } }),
      3,
    );
    state = r.status === 200 ? r.json('state') : undefined;
    if (state === 'CONFIRMED' || state === 'REFUNDED' || state === 'EXPIRED') break;
  }
  rec('final', r, {
    b: buyer,
    order: orderId,
    hold: hold.holdId,
    seat: MODE === 'GA' ? 'GA' : hold.seats[0].block + '/' + hold.seats[0].seat,
    state: state,
    ticketMs: Date.now() - t0,
  });
}

export function handleSummary(data) {
  return { '/tmp/k6/summary.json': JSON.stringify(data) };
}
