/**
 * Protocol model (a small TLA+-style simulation in fast-check) of the escrow design,
 * docs/design.md §5. NOT the deployed code: an executable spec of the algorithm,
 * explored under faults DynamoDB Local can't produce:
 *   - two regions, each with its own replica; async replication with random delay,
 *     last-writer-wins by the WRITER'S clock (like MREC)
 *   - clock skew between regions (|skew| <= 500 ms)
 *   - region crash / recover, inter-region partition / heal, region cut off from the witness
 *   - a linearizable witness for leases (third region)
 * Each region runs its background loops on every 1 s tick (renew, watch peer, confirm
 * pending sales), like the deployed lease Lambda and webhook worker.
 *
 * Safety property (G2): no seat is ever *told confirmed* to two different buyers.
 *
 * Ablations: turning off any one mechanism must let fast-check find a counterexample,
 * which shows each one is necessary:
 *   noWitness  - 'peer looks dead' judged from replicated heartbeats instead of a referee
 *                (split-brain: both sides confirm DEGRADED during a partition)
 *   noEpochs   - one seat record for all epochs (a late write resurrects a sold seat)
 *   noReplWait - tell the buyer as soon as the local write commits
 *   noEpochCheck - replicate-before-confirm without "peer still sees me as owner"
 *                  (the bug this model found in v1 of finishConfirm)
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

const L = 15_000; // lease
const SAFETY = 2_000;
const MARGIN = 5_000;
const SEATS = ['s0', 's1', 's2'];
const R = ['A', 'B'] as const;
type Region = (typeof R)[number];
const other = (r: Region): Region => (r === 'A' ? 'B' : 'A');

export interface Flags {
  witness: boolean;
  epochs: boolean;
  replWait: boolean;
  epochCheck: boolean;
  /**
   * Hand-back gate: DRAIN_ALL (as built: the peer has EVERY write I made), DRAIN (the returned
   * blocks' ownership + seat items only), OWNERSHIP_ONLY (their ownership items only), ONE_STEP.
   */
  handBack: 'DRAIN_ALL' | 'DRAIN' | 'OWNERSHIP_ONLY' | 'ONE_STEP';
}
export const FULL: Flags = {
  witness: true,
  epochs: true,
  replWait: true,
  epochCheck: true,
  handBack: 'DRAIN_ALL',
};

type SeatVal = { kind: 'seat'; status: 'AVAILABLE' | 'SOLD'; buyer?: string; epoch: number };
type BlockVal = { kind: 'block'; owner: Region; epoch: number };
type BeatVal = { kind: 'beat'; at: number };
interface Cell {
  val: SeatVal | BlockVal | BeatVal;
  ts: number;
}

/** Home region of a seat's block (the owner at epoch 1). */
const home = (s: string): Region => (s === 's2' ? 'B' : 'A');

export class World {
  t = 0;
  seq = 0;
  store: Record<Region, Map<string, Cell>> = { A: new Map(), B: new Map() };
  outbox: Record<Region, { key: string; cell: Cell; at: number }[]> = { A: [], B: [] };
  alive: Record<Region, boolean> = { A: true, B: true };
  isolated: Record<Region, boolean> = { A: false, B: false }; // can't reach the witness
  partitioned = false;
  witness: Record<Region, { holder: Region; epoch: number; rvn: number }> = {
    A: { holder: 'A', epoch: 1, rvn: 0 },
    B: { holder: 'B', epoch: 1, rvn: 0 },
  };
  validUntil: Record<Region, number> = { A: -1, B: -1 };
  watch: Record<Region, { rvn: number; at: number } | undefined> = { A: undefined, B: undefined };
  pending: { r: Region; seat: string; buyer: string; epoch: number }[] = [];
  told = new Map<string, Set<string>>();
  stats = { sold: 0, told: 0, takeovers: 0, handbacks: 0 };

  constructor(
    readonly f: Flags,
    readonly skew: Record<Region, number>,
  ) {
    for (const r of R)
      for (const s of SEATS) {
        this.store[r].set(`blk:${s}:1`, {
          val: { kind: 'block', owner: home(s), epoch: 1 },
          ts: 0,
        });
        this.store[r].set(this.seatKey(s, 1), {
          val: { kind: 'seat', status: 'AVAILABLE', epoch: 1 },
          ts: 0,
        });
      }
  }

  clock = (r: Region) => this.t + this.skew[r];
  seatKey = (s: string, e: number) => (this.f.epochs ? `seat:${s}:${e}` : `seat:${s}`);

  write(r: Region, key: string, val: Cell['val']) {
    const cell = { val, ts: this.clock(r) * 1000 + (this.seq++ % 1000) };
    this.apply(r, key, cell);
    this.outbox[r].push({ key, cell, at: this.t + 100 + ((this.seq * 7919) % 4000) });
  }
  apply(r: Region, key: string, cell: Cell) {
    const cur = this.store[r].get(key);
    if (!cur || cell.ts > cur.ts) this.store[r].set(key, cell); // last writer wins
  }
  deliver() {
    for (const from of R) {
      if (!this.alive[from] || this.partitioned) continue; // stuck until recovery / heal
      const due = this.outbox[from].filter((m) => m.at <= this.t);
      this.outbox[from] = this.outbox[from].filter((m) => m.at > this.t);
      for (const m of due) this.apply(other(from), m.key, m.cell);
    }
  }
  block(r: Region, s: string) {
    let best: BlockVal = { kind: 'block', owner: 'A', epoch: 0 };
    for (const [k, c] of this.store[r])
      if (k.startsWith(`blk:${s}:`) && c.val.kind === 'block' && c.val.epoch > best.epoch)
        best = c.val;
    return best;
  }
  /** Seat state at epoch e as region r sees it (lazy copy-forward from older epochs). */
  seat(r: Region, s: string, e: number): SeatVal {
    const keys = this.f.epochs
      ? Array.from({ length: e }, (_, i) => `seat:${s}:${e - i}`)
      : [`seat:${s}`];
    for (const k of keys) {
      const c = this.store[r].get(k);
      if (c?.val.kind === 'seat') return c.val;
    }
    return { kind: 'seat', status: 'AVAILABLE', epoch: e };
  }
  /** Has region r taken over its peer (referee says so, or heartbeats look stale without one)? */
  peerDeadTo(r: Region): boolean {
    const p = other(r);
    if (this.f.witness) return this.witness[p].holder === r && !this.isolated[r];
    const beat = this.store[r].get(`beat:${p}`)?.val;
    return this.t >= 20_000 && this.clock(r) - (beat?.kind === 'beat' ? beat.at : 0) >= L + MARGIN;
  }
  fenced = (r: Region) => !this.alive[r] || this.clock(r) >= this.validUntil[r];

  // ---- background loops (every tick) ---------------------------------------------
  renew(r: Region) {
    if (!this.alive[r] || this.isolated[r]) return;
    if (this.f.witness) {
      if (this.witness[r].holder !== r) return void (this.validUntil[r] = -1);
      this.witness[r].rvn++;
    } else {
      this.write(r, `beat:${r}`, { kind: 'beat', at: this.clock(r) });
    }
    this.validUntil[r] = this.clock(r) + L - SAFETY;
  }
  watchPeer(r: Region) {
    if (!this.alive[r]) return;
    const p = other(r);
    if (this.f.witness) {
      if (this.isolated[r] || this.witness[p].holder === r) return;
      const w = this.witness[p];
      const seen = this.watch[r];
      if (!seen || seen.rvn !== w.rvn)
        return void (this.watch[r] = { rvn: w.rvn, at: this.clock(r) });
      if (this.clock(r) - seen.at < L + MARGIN) return;
      w.holder = r; // CAS on rvn at a linearizable referee: one taker only
      w.epoch++;
      w.rvn++;
    } else {
      const beat = this.store[r].get(`beat:${p}`)?.val;
      const last = beat?.kind === 'beat' ? beat.at : 0;
      if (this.t < 20_000 || this.clock(r) - last < L + MARGIN) return;
    }
    let adopted = false;
    for (const s of SEATS) {
      const b = this.block(r, s);
      if (b.owner === p) {
        this.write(r, `blk:${s}:${b.epoch + 1}`, { kind: 'block', owner: r, epoch: b.epoch + 1 });
        adopted = true;
      }
    }
    if (adopted) this.stats.takeovers++;
  }
  confirmPending(r: Region) {
    if (!this.alive[r]) return;
    const p = other(r);
    const peerReachable = this.alive[p] && !this.partitioned;
    for (const x of this.pending.filter((q) => q.r === r)) {
      const local = this.seat(r, x.seat, x.epoch);
      if (local.status !== 'SOLD' || local.buyer !== x.buyer) {
        this.pending = this.pending.filter((q) => q !== x); // lost: refunded, never told
        continue;
      }
      if (peerReachable) {
        const pb = this.block(p, x.seat);
        if (this.f.epochCheck && (pb.epoch > x.epoch || pb.owner !== r)) {
          this.pending = this.pending.filter((q) => q !== x); // BLOCK_MOVED -> refund
          continue;
        }
        const ps = this.seat(p, x.seat, x.epoch);
        if (ps.status === 'SOLD' && ps.buyer === x.buyer) {
          this.tell(x);
          continue;
        }
      }
      // DEGRADED: the peer is dead to me, I still hold my own slot, my view still has me
      // owning the block at the sale's epoch.
      const ownSlotMine = this.f.witness ? this.witness[r].holder === r && !this.isolated[r] : true;
      const b = this.block(r, x.seat);
      if (
        this.peerDeadTo(r) &&
        ownSlotMine &&
        !this.fenced(r) &&
        b.owner === r &&
        b.epoch === x.epoch
      ) {
        this.tell(x);
      }
    }
  }
  /**
   * Operator hand-back (Sprint 5): the region holding its peer's slot returns it, in two
   * phases. The model rejected two simpler versions:
   * - one step: the home region got its slot back before it had seen the borrower's
   *   sales, and sold them again;
   * - eagerly copying seat state to the new epoch: the borrower's own view could be
   *   stale (missing a sale the home region made just before it was cut off), and the
   *   copy froze that stale "AVAILABLE" in place.
   * 1. Return the blocks: new ownership items (epoch+1, owner = home). The holder stops
   *    selling them at once (its own seat writes check ownership locally).
   * 2. Give the witness slot back only when the HOME region's replica has the new
   *    ownership items AND every seat write the holder ever made in those blocks
   *    (replication drained). Until then the action is a no-op; retry later.
   * Allowed at any time (even while the home region is down), stricter than the runbook.
   */
  handBack(r: Region) {
    const p = other(r);
    if (!this.alive[r] || this.isolated[r] || !this.f.witness || this.witness[p].holder !== r)
      return;
    let wrote = false;
    for (const s of SEATS) {
      const b = this.block(r, s);
      if (home(s) !== p || b.owner !== r) continue;
      this.write(r, `blk:${s}:${b.epoch + 1}`, { kind: 'block', owner: p, epoch: b.epoch + 1 });
      wrote = true;
    }
    if (wrote && this.f.handBack !== 'ONE_STEP') return; // phase 2 needs replication first
    if (this.f.handBack !== 'ONE_STEP' && this.partitioned) return; // can't read the replica
    if (this.f.handBack === 'DRAIN_ALL') {
      // Every write I ever made, MY OWN blocks included: a sale I confirmed DEGRADED while
      // holding the peer's slot may exist only in my replica. Once the peer has its slot
      // back it can take mine (if I die) and must not copy forward a view that lacks it.
      for (const [k, c] of this.store[r])
        if (!k.startsWith('beat:') && (this.store[p].get(k)?.ts ?? -Infinity) < c.ts) return;
    } else
      for (const s of SEATS) {
        if (home(s) !== p) continue;
        const mine = this.block(r, s);
        // A block I never had or already moved on; ONE_STEP doesn't wait at all.
        if (mine.owner !== p || this.f.handBack === 'ONE_STEP') continue;
        for (const [k, c] of this.store[r]) {
          const relevant =
            k.startsWith(`blk:${s}:`) ||
            (this.f.handBack === 'DRAIN' && (k === `seat:${s}` || k.startsWith(`seat:${s}:`)));
          if (relevant && (this.store[p].get(k)?.ts ?? -Infinity) < c.ts) return; // not drained
        }
      }
    this.witness[p] = { holder: p, epoch: this.witness[p].epoch + 1, rvn: this.witness[p].rvn + 1 };
    this.stats.handbacks++;
  }
  tell(x: { seat: string; buyer: string }) {
    const set = this.told.get(x.seat) ?? new Set<string>();
    set.add(x.buyer);
    this.told.set(x.seat, set);
    this.pending = this.pending.filter((q) => !(q.seat === x.seat && q.buyer === x.buyer));
    this.stats.told++;
  }
  tick(seconds: number) {
    for (let i = 0; i < seconds; i++) {
      this.t += 1_000;
      this.deliver();
      for (const r of R) {
        this.renew(r);
        this.watchPeer(r);
        this.confirmPending(r);
      }
    }
  }

  // ---- buyer / fault actions -------------------------------------------------------
  buy(r: Region, s: string, buyer: string) {
    if (this.fenced(r)) return;
    const b = this.block(r, s);
    if (b.owner !== r) return; // the API forwards; a buy at the owner is its own action
    if (this.seat(r, s, b.epoch).status !== 'AVAILABLE') return;
    this.write(r, this.seatKey(s, b.epoch), {
      kind: 'seat',
      status: 'SOLD',
      buyer,
      epoch: b.epoch,
    });
    this.stats.sold++;
    if (this.f.replWait) this.pending.push({ r, seat: s, buyer, epoch: b.epoch });
    else this.tell({ seat: s, buyer });
  }
  /** Unpaid hold expires: an unconfirmed sale goes back on sale. */
  release(r: Region, s: string) {
    if (this.fenced(r)) return;
    const b = this.block(r, s);
    if (b.owner !== r) return;
    const cur = this.seat(r, s, b.epoch);
    if (cur.status !== 'SOLD' || !cur.buyer || this.told.get(s)?.has(cur.buyer)) return;
    this.pending = this.pending.filter((p) => !(p.seat === s && p.buyer === cur.buyer));
    this.write(r, this.seatKey(s, b.epoch), { kind: 'seat', status: 'AVAILABLE', epoch: b.epoch });
  }

  violation(): string | undefined {
    for (const [s, buyers] of this.told)
      if (buyers.size > 1) return `${s} told to ${[...buyers].join(', ')}`;
    return undefined;
  }
}

const regionArb = fc.constantFrom<Region>('A', 'B');
const action = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 1, max: 30 }).map((s) => ['tick', s] as const) },
  {
    weight: 6,
    arbitrary: fc
      .tuple(regionArb, fc.constantFrom(...SEATS), fc.integer({ min: 0, max: 9 }))
      .map(([r, s, b]) => ['buy', r, s, `u${b}`] as const),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(regionArb, fc.constantFrom(...SEATS))
      .map(([r, s]) => ['release', r, s] as const),
  },
  { weight: 1, arbitrary: regionArb.map((r) => ['crash', r] as const) },
  { weight: 1, arbitrary: regionArb.map((r) => ['recover', r] as const) },
  { weight: 1, arbitrary: regionArb.map((r) => ['isolate', r] as const) },
  { weight: 1, arbitrary: regionArb.map((r) => ['unisolate', r] as const) },
  { weight: 1, arbitrary: fc.constantFrom(['partition'] as const, ['heal'] as const) },
  { weight: 2, arbitrary: regionArb.map((r) => ['handback', r] as const) },
);
export const scenarioWithSkew = (maxSkewMs: number) =>
  fc.record({
    skewA: fc.integer({ min: -maxSkewMs, max: maxSkewMs }),
    skewB: fc.integer({ min: -maxSkewMs, max: maxSkewMs }),
    steps: fc.array(action, { minLength: 30, maxLength: 150, size: 'max' }),
  });
/** Realistic: Amazon Time Sync keeps regions within milliseconds; we allow ±500 ms. */
export const scenario = scenarioWithSkew(500);
/** Pathological: clocks off by up to ±30 s (longer than the takeover wait). */
export const bigSkew = scenarioWithSkew(30_000);
type Scenario = { skewA: number; skewB: number; steps: readonly (readonly unknown[])[] };

export function run(f: Flags, sc: Scenario): { violation?: string; stats: World['stats'] } {
  const w = new World(f, { A: sc.skewA, B: sc.skewB });
  w.tick(1);
  for (const [k, a, b, c] of sc.steps as (readonly [string, ...unknown[]])[]) {
    if (k === 'tick') w.tick(a as number);
    else if (k === 'buy') w.buy(a as Region, b as string, c as string);
    else if (k === 'release') w.release(a as Region, b as string);
    else if (k === 'crash') w.alive[a as Region] = false;
    else if (k === 'recover') w.alive[a as Region] = true;
    else if (k === 'isolate') w.isolated[a as Region] = true;
    else if (k === 'unisolate') w.isolated[a as Region] = false;
    else if (k === 'partition') w.partitioned = true;
    else if (k === 'heal') w.partitioned = false;
    else if (k === 'handback') w.handBack(a as Region);
    const v = w.violation();
    if (v) return { violation: v, stats: w.stats };
  }
  w.alive = { A: true, B: true };
  w.partitioned = false;
  w.isolated = { A: false, B: false };
  w.tick(30); // let everything settle and every pending sale resolve
  return { ...(w.violation() ? { violation: w.violation()! } : {}), stats: w.stats };
}

const RUNS = Number(process.env.MODEL_RUNS ?? 5000);

/**
 * Found 29 Nov 2026 by the ±30 s full-protocol run (seed 466946745), shrunk by fast-check
 * (skew 0): B sells its own s2 DEGRADED while A is down; B hands A's slot back with the
 * sale still unreplicated (the gate only checked the RETURNED blocks); B crashes; A takes
 * B's slot and resells s2 from its stale replica. ADR-0016.
 */
export const DEGRADED_HANDBACK_CX: Scenario = {
  skewA: 0,
  skewB: 0,
  steps: [
    ['crash', 'A'],
    ['tick', 3],
    ['tick', 17],
    ['handback', 'B'],
    ['tick', 4],
    ['buy', 'B', 's2', 'u0'],
    ['tick', 1],
    ['handback', 'B'],
    ['recover', 'A'],
    ['crash', 'B'],
    ['handback', 'A'],
    ['release', 'A', 's0'],
    ['buy', 'A', 's0', 'u0'],
    ['tick', 1],
    ['tick', 1],
    ['release', 'A', 's0'],
    ['handback', 'A'],
    ['buy', 'A', 's0', 'u0'],
    ['tick', 19],
    ['isolate', 'A'],
    ['buy', 'A', 's0', 'u0'],
    ['buy', 'A', 's2', 'u1'],
    ['tick', 1],
    ['tick', 1],
    ['crash', 'A'],
    ['buy', 'A', 's0', 'u0'],
    ['unisolate', 'A'],
    ['tick', 1],
    ['isolate', 'A'],
    ['tick', 1],
    ['tick', 1],
    ['handback', 'A'],
    ['handback', 'A'],
    ['release', 'A', 's0'],
    ['tick', 1],
    ['buy', 'A', 's0', 'u0'],
    ['recover', 'A'],
    ['tick', 1],
    ['tick', 1],
    ['buy', 'A', 's0', 'u0'],
  ],
};

describe('escrow protocol model (design §5)', () => {
  it('regression: a DEGRADED sale must reach the peer before its slot is handed back (ADR-0016)', () => {
    expect(run({ ...FULL, handBack: 'DRAIN' }, DEGRADED_HANDBACK_CX).violation).toBe(
      's2 told to u0, u1',
    );
    expect(run(FULL, DEGRADED_HANDBACK_CX).violation).toBeUndefined();
  });

  for (const [label, arb] of [
    ['±500 ms skew', scenario],
    ['±30 s skew', bigSkew],
  ] as const) {
    it(`full protocol, ${label}: no seat is ever told confirmed to two buyers (${RUNS} runs)`, () => {
      const total = { sold: 0, told: 0, takeovers: 0, handbacks: 0 };
      fc.assert(
        fc.property(arb, (sc) => {
          const r = run(FULL, sc);
          total.sold += r.stats.sold;
          total.told += r.stats.told;
          total.takeovers += r.stats.takeovers;
          total.handbacks += r.stats.handbacks;
          expect(r.violation).toBeUndefined();
        }),
        { numRuns: RUNS },
      );
      // Coverage guard: the runs must actually exercise sales, confirmations and takeovers.
      console.log(`[full ${label}] totals`, JSON.stringify(total));
      expect(total.told).toBeGreaterThan(RUNS);
      expect(total.takeovers).toBeGreaterThan(RUNS / 10);
      expect(total.handbacks).toBeGreaterThan(RUNS / 20);
    }, 300_000);
  }

  for (const [name, flags, arb, runs = 50_000] of [
    ['noWitness ("peer dead" from replicated heartbeats)', { ...FULL, witness: false }, scenario],
    ['noReplWait (tell before the peer has it)', { ...FULL, replWait: false }, scenario],
    ['noEpochCheck (v1 finishConfirm)', { ...FULL, epochCheck: false }, scenario],
    ['noEpochs, clocks off by up to 30 s', { ...FULL, epochs: false }, bigSkew],
    ['hand-back in one step', { ...FULL, handBack: 'ONE_STEP' }, scenario],
    [
      'hand-back waits for ownership items only',
      { ...FULL, handBack: 'OWNERSHIP_ONLY' },
      scenario,
      300_000,
    ], // rare: ~1 in 40-90k runs
  ] as const satisfies readonly (readonly [string, Flags, typeof scenario, number?])[]) {
    it(`ablation ${name}: fast-check finds a double sale`, () => {
      const out = fc.check(
        fc.property(arb, (sc) => run(flags, sc).violation === undefined),
        { numRuns: runs, seed: 20261128 }, // fixed: these are existence proofs, not a search that may flake,
      );
      expect(out.failed, 'expected a counterexample').toBe(true);
      const cx = out.counterexample?.[0] as Scenario | undefined;
      console.log(
        `[${name}] counterexample after ${out.numRuns} runs (${cx?.steps.length} steps, skew A=${cx?.skewA} B=${cx?.skewB}): ${run(flags, cx!).violation}`,
      );
    }, 300_000);
  }
});
