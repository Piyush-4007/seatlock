// Baseline B3 (MRSC) buyers: same arrival pattern and seat choice as spike.js's buyers,
// but only the part where consistency matters: claim a seat (hold), then sell it (confirm).
// No waiting room and no payment (identical in every design). Ops are logged in the same
// JSON shape as spike.js so check-b3.ts can verify G1/G2 from what clients were told.
import http from 'k6/http';
import { sleep } from 'k6';
import { Trend } from 'k6/metrics';

const E = __ENV;
const BASES = E.BASES.split(',');
const EVENT = E.EVENT;
const BLOCKS = Number(E.BLOCKS);
const BLOCK_SIZE = Number(E.BLOCK_SIZE);
const RUNNER = E.RUNNER || 'r0';
const opMs = new Trend('op_ms', true);

export const options = {
  scenarios: {
    buyers: {
      executor: 'ramping-arrival-rate',
      exec: 'buyer',
      gracefulStop: '120s',
      startRate: 0,
      timeUnit: '1s',
      preAllocatedVUs: 500,
      maxVUs: 8000,
      stages: [
        { target: Number(E.BUYER_RATE || 0), duration: E.RAMP || '10s' },
        { target: Number(E.BUYER_RATE || 0), duration: E.HOLD_FOR || '20s' },
      ],
    },
  },
  summaryTrendStats: ['avg', 'p(50)', 'p(95)', 'p(99)', 'max', 'count'],
};

const J = { 'content-type': 'application/json' };
const base = () => BASES[__VU % BASES.length];
function code(r) {
  try {
    return r.json('error.code');
  } catch {
    return undefined;
  }
}
function rec(op, r, extra) {
  opMs.add(r.timings.duration, { op: op });
  console.log(
    JSON.stringify(
      Object.assign(
        {
          op: op,
          s: r.status,
          c: r.status >= 400 ? code(r) : undefined,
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
function withRetry(fn, tries) {
  let r;
  for (let i = 0; i < tries; i++) {
    r = fn();
    if (r.status !== 0 && r.status !== 429 && r.status < 500) return r;
    sleep(Math.min(4, 0.2 * Math.pow(2, i)) * (0.5 + Math.random()));
  }
  return r;
}

export function buyer() {
  const t0 = Date.now();
  const b = `${RUNNER}-${__VU}-${__ITER}`;
  let hold;
  let pick;
  for (let a = 0; a < 8 && !hold; a++) {
    const block = 'B' + String(1 + Math.floor(Math.random() * BLOCKS)).padStart(3, '0');
    const seat = 'S' + String(1 + Math.floor(Math.random() * BLOCK_SIZE)).padStart(3, '0');
    pick = { eventId: EVENT, block: block, seat: seat };
    const r = withRetry(
      () =>
        http.post(`${base()}/b3/holds`, JSON.stringify(Object.assign({ buyerId: b }, pick)), {
          headers: J,
          tags: { op: 'hold' },
        }),
      4,
    );
    rec('hold', r, { b: b, seat: `${block}/${seat}`, attempt: a });
    if (r.status === 201) hold = r.json();
    else if (code(r) !== 'SEAT_UNAVAILABLE') break;
  }
  if (!hold) return;
  const r = withRetry(
    () =>
      http.post(
        `${base()}/b3/confirm`,
        JSON.stringify(Object.assign({ holdId: hold.holdId }, pick)),
        {
          headers: J,
          tags: { op: 'order' },
        },
      ),
    5,
  );
  rec('final', r, {
    b: b,
    hold: hold.holdId,
    seat: `${pick.block}/${pick.seat}`,
    state: r.status === 200 ? 'CONFIRMED' : 'FAILED',
    ticketMs: Date.now() - t0,
  });
}

export function handleSummary(data) {
  return { '/tmp/k6/summary.json': JSON.stringify(data) };
}
