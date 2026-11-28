# Results

Only measured numbers go here, each with the run that produced it. Sample sizes are stated; a single sample is labelled as one.

## Sprint 1: single region (Mumbai), 26 Nov 2026

Deployed commit `7842414`, API in `ap-south-1`, event `live11261746` (20 seats, 2 blocks).
Reproduce: `services/booking/scripts/live-check.ts` (see the script header).

| Check                                                   | Result                                                                                                                                                            |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /holds` retried 5× with one `Idempotency-Key`     | 5 × `201`, **1 hold id**, 4 responses marked `idempotent-replay`                                                                                                  |
| Second buyer requests the held seat                     | `409 SEAT_UNAVAILABLE`                                                                                                                                            |
| **G5**: unpaid hold (TTL 300 s) released by the sweeper | **37.8 s after expiry** (budget 70 s). _One sample_; the sweeper also emits `Seatlock/HoldReleaseLagMs` for every release, which the S3 load tests will aggregate |
| Seat holdable again after expiry                        | `201`                                                                                                                                                             |

### Correctness tests (local DynamoDB Local + CI)

| Test                                                                                                                                                      | Runs                          | Result                                                                                                       |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Model-based property test (random hold / concurrent race / cancel / clock jump / sweep sequences vs a reference model; invariants I1–I4 after every step) | 1,000 locally, 200 per CI run | ✅ 0 failures. Found and fixed 1 real bug (a reused hold id for a different request was returned as success) |
| 50 concurrent buyers, 1 seat                                                                                                                              | 1                             | exactly 1 winner                                                                                             |
| GA burst: 40 buyers, 30 capacity, 5 shards                                                                                                                | 1                             | ≤ 30 winners, counter never < 0                                                                              |
| Key-format properties (epoch ordering, prefix isolation, bucket mapping)                                                                                  | 10,000 each                   | ✅                                                                                                           |

## Sprint 2: payments under chaos (Mumbai), 26 Nov 2026

Deployed commit `514a7ba`. Event `chaos11261837` (1,000 seats). Run `frmwxki7m2`, 427 s end to end.
Reproduce: `mock-gateway/scripts/faults.ts --preset chaos`, then `services/booking/scripts/fault-run.ts --n 1000`.

**Gateway faults, all on at once:** every webhook +2 s and a random 0–20 s extra (reordering); 2 extra copies of every webhook **with new event ids** (defeats id-based dedupe); 10 % of webhooks dropped; 10 % of card payments declined; 10 % of payments captured but answered `504` (response lost after the money moved).

**Buyers:** 800 pay once, 102 double-click pay, 98 abandon checkout. Every client request was retried on 429/5xx with the same idempotency key (993 retries, 691 × `429` from the 50 rps throttle).

| Check                                           | Result                                                     |
| ----------------------------------------------- | ---------------------------------------------------------- |
| **G3**: captures per order                      | max **1** (1,000 intents, 902 captures, 0 orders with two) |
| **G3**: reconciler double charges               | **0**                                                      |
| **G4**: reconciler orphans (grace 0)            | **0**: 902 captured, 902 confirmed with a ticket           |
| Seats SOLD == confirmed orders == kept captures | **902 = 902 = 902**                                        |
| Abandoned checkouts                             | 98 → `EXPIRED`, intent cancelled, seat back on sale        |
| All orders terminal                             | ✅ (902 `CONFIRMED`, 98 `EXPIRED`, 0 errors)               |

**What the timeline shows:** 817 orders were confirmed by webhooks within ~2 min. The other 85 paid orders had their webhooks dropped; they were confirmed when the sweeper settled each hold with the gateway at expiry (minute 5–7). No booking needed a refund in this run: with settle-before-release, a capture can't outlive its hold in a single region. The refund path (hold released unsettled) is exercised by the property test below and becomes live in Sprint 4's failover.

### Correctness tests added in Sprint 2

| Test                                                                                                                                                                                              | Runs                          | Result                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | --------------------------------------------- |
| Delivery-chaos property test (random faults × buyer behaviours incl. hold released unsettled; deliveries shuffled around a mid-stream sweep; refunds + self-healing reconciler; invariants P1–P4) | 1,000 locally, 200 per CI run | ✅ 0 failures                                 |
| Mutation check: refunds silently never start                                                                                                                                                      | 1 planted mutant              | **caught**, shrunk to a 2-step counterexample |
| Gateway semantics (capture once under 5 concurrent pays, cancel vs pay, idempotent refunds, fault switches, signature tamper/replay)                                                              | 8                             | ✅                                            |
| Saga integration (duplicates, reordering, lost webhook → sweeper, abandoned checkout, capture after release → refund, reconciler)                                                                 | 9                             | ✅                                            |

## Sprint 3: waiting room + first spike tests (Mumbai, via CloudFront), 27–28 Nov 2026

**Setup:** 3 × c7g.xlarge Spot k6 runners (k6 v2.4.0) in ap-south-1, all traffic through the CloudFront edge. Per run, two scenarios together:

- **Join flood:** 0 → 2,000 queue joins/s in 10 s, held 30 s, on a separate "joiners" event (stresses the waiting-room counter).
- **Buyers:** 0 → 300 journeys/s in 10 s, held 30 s, on a 10,000-seat event (200 blocks × 50). Journey: join → wait for admission (400/s, sale opens 5 s in) → event page → hold a random seat (up to 8 tries) → order → pay at the gateway → poll until the ticket.

Session-only limits: API stage throttle 5,000 rps, 10 SQS pollers. Defaults are restored after the session. Reproduce: `loadtest/run.ts` (see header), checker `loadtest/check.ts`.

### The bottleneck hunt

| Run    | Queue counter                      | Tickets sold | Flood joins OK             | Peak joins/s | Peak holds/s | DynamoDB write throttles | G1 / G2 / DB |
| ------ | ---------------------------------- | ------------ | -------------------------- | ------------ | ------------ | ------------------------ | ------------ |
| **A2** | 1 item                             | 1,179        | 33,130 / 67,788 (49 %)     | 1,411        | 144          | 123,179                  | ✅ ✅ ✅     |
| **B**  | 32 items, **sort-key** shards      | 2,564        | 30,459 / 67,863 (45 %)     | 1,465        | 165          | 137,073                  | ✅ ✅ ✅     |
| **C**  | 32 items, **partition-key** shards | **5,135**    | **66,406 / 69,257 (96 %)** | **2,188**    | **489**      | 39,727                   | ✅ ✅ ✅     |

**Bottleneck 1: hot key (A2).** One counter item takes every join. Its physical partition saturates (~1,000 writes/s), and **everything else stored on that partition is throttled with it**. Holds and orders, on completely different keys, failed with `ThrottlingException` (8,714 holds, 758 orders in Logs Insights). Slow, retrying Lambdas then **exhausted the account's entire 1,000-concurrency pool** (≈97,500 throttles in run A), which spilled 429/503s onto every route, the payment gateway included.

**Bottleneck 2: my first fix was wrong (B).** The 32 shards were sort keys under one partition key, so they still shared one partition: no relief at all. Sharding must spread the **partition** key (`QUEUE#<event>#S007`).

**Fix (C):** partition-key shards gave 4.4× the tickets and 96 % of the flood joins accepted.

**Bottleneck 3: table warm throughput (C).** The peak minute consumed 269,683 write units (≈4,500/s), above the table's **4,000 WCU/s warm throughput** (what a young on-demand table absorbs instantly). Holds are write-heavy: a 4-item transaction at 2× per item plus the idempotency record is ~10 WCU per attempt, failed attempts included. **Next levers:** pre-warm the table (DynamoDB warm throughput) and cut write amplification (lighter idempotency record, avoid hold attempts on seats known taken).

### Run C in detail

| Metric                                                  | Value                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------- |
| Requests in 103 s                                       | 113,919                                                             |
| Buyers who joined → admitted → held → paid → **ticket** | 6,587 → 6,587 → 5,262 → 5,135 → **5,135**                           |
| Join p50 / p95 / p99 (flood)                            | 19 / 196 / 888 ms                                                   |
| Queue-status p50 / p99                                  | 14 / 549 ms (signature check + arithmetic, no DB)                   |
| Event page p50 / p99                                    | 1 / 4 ms (**CloudFront cache**)                                     |
| Hold p50 / p95 / p99                                    | 83 / 1,204 / 1,496 ms                                               |
| Pay p50 / p99                                           | 42 / 600 ms                                                         |
| Queue wait p50 / p99                                    | 9.2 / 21.4 s (admission at 400/s by design)                         |
| Time to ticket p50 / p95                                | 34.8 / 86.2 s (queue wait + payment webhook pipeline + 2 s polling) |
| Fairness: Spearman(join time, position)                 | 0.982                                                               |
| **G1** confirmed ≤ capacity                             | ✅ 5,135 ≤ 10,000                                                   |
| **G2** no seat confirmed twice                          | ✅ 0 violations                                                     |
| DB: every seat a client was told is SOLD                | ✅ 5,135 = 5,135, 0 ghost sales                                     |

### Edge smoke test (12/12)

Unadmitted and forged booking calls → **401 at the edge** (no Lambda invoked); non-`/api` paths → 404; event page served as `Hit from cloudfront` on repeat; one admission → exactly one hold (`ADMISSION_ALREADY_USED` on a second); full journey to a `CONFIRMED` ticket through CloudFront.

### Honest caveats

- The harness, not the system, capped buyers at ~6.5–7.5 k of the ~10.5 k planned: each runner's k6 VU limit (8,000) was hit because journeys last 30–90 s. Buyer counts above are what actually ran.
- Not every buyer who got in also got a seat: random seat picks hit `SEAT_UNAVAILABLE` as inventory drained (2,652 in C). A seat map would help real buyers.
- A first run (A) was cut short by k6's default 30 s `gracefulStop`; it is excluded. Its join-flood data matches A2.
- Cost per booking: from Cost Explorer once the session's charges settle (≈24 h).

## Sprint 4: two regions + escrow (Mumbai + Hyderabad), 28 Nov 2026

**Setup:** the same 3 × c7g.xlarge Spot k6 runners. Each run: 6,222 buyers (0 → 250 journeys/s in 10 s, held 20 s) on a **1,000-seat** event, 50/50 block ownership, split evenly across `api-mum` and `api-hyd` unless noted. Session-only limits as in Sprint 3. Driver: `loadtest/storms.ps1` (final set: tag 2817).

### Result (final build)

| Run                                   | Consistency | Tickets confirmed  | Seats sold twice | Time to ticket p50 / p99 | G1 / G2 / DB |
| ------------------------------------- | ----------- | ------------------ | ---------------- | ------------------------ | ------------ |
| **B2-1** (baseline)                   | naive       | **1,078**          | **≥ 20** ¹       | 2.4 / 5.1 s              | ❌ ❌ ✅     |
| **B2-2** (baseline)                   | naive       | **1,098**          | **≥ 20** ¹       | 2.3 / 2.6 s              | ❌ ❌ ✅     |
| **B4-1 … B4-5**                       | escrow      | **1,000** in all 5 | **0** in all 5   | 4.4–4.7 / 8.4–10.5 s     | ✅ ✅ ✅     |
| **G9-a**: 90 % of buyers in Hyderabad | escrow, GA  | **1,000**          | 0                | 6.4 / 10.8 s             | ✅ ✅ ✅     |
| **G9-b**: 100 % in Hyderabad          | escrow, GA  | **1,000**          | 0                | 6.5 / 10.7 s             | ✅ ✅ ✅     |

¹ The checker lists at most 20 examples; 78 and 98 extra tickets were confirmed.

- **Naive oversells.** Each region writes seats from its own replica, so 78 and 98 tickets were confirmed for seats the other region had already sold: the bug escrow exists to prevent.
- **Escrow: exactly 1,000, zero double sales, 5 of 5 runs.** Every sale sold out within the 30 s load window, with 0 DynamoDB throttles and no 500s.
- **G9: no stranded inventory.** Hyderabad owned half the stock but got 90–100 % of the demand. It sold its half, then forwarded to Mumbai, and the sale still closed at exactly 1,000.
- **The price of correctness is ~2 s per buyer** (4.5 s vs 2.3 s at p50): replicate-before-confirm waits for the other region to see the sale (replication: 0.25 s average, 1.2 s max in these runs).

| Metric (escrow seated, 5 runs) | Value                                         |
| ------------------------------ | --------------------------------------------- |
| Hold p50 / p99                 | 60–66 / 123–220 ms (naive: 35–37 / 72–101 ms) |
| DynamoDB write throttles       | 0 (both regions, CloudWatch)                  |
| Cross-region replication       | 0.23–0.25 s average, 1.16 s max               |

### Three bugs the storms found, in order

Each storm set exposed the next bottleneck. All three are fixed; the table above is the build with all three fixes.

**1. Shared fence item → both regions fenced (ADR-0011).** The first escrow storm sold 435, then 79, then 0 tickets. Every seat transaction carried a `ConditionCheck` on the single `FENCE#<region>` item, so under load transactions conflicted with each other, and the lease Lambda's fence write failed with `TransactionConflictException`. That error ended the lease loop, renewals stopped, each region took over the other (`staleMs` 42,733 and 20,524) and both fenced. Nothing was sold twice, but selling stopped. _Fix:_ check the fence on the region's own clock before each write (what the protocol model verifies) and keep the lease loop alive on errors.

**2. Confirms processed one at a time → 45 s to a ticket.** With fix 1, the five escrow runs sold 997–1,000 with 0 double sales, but the median buyer waited **40–47 s** (naive: 2.3 s). Order timestamps showed where: 36 s median from order to payment-processed, not in seat picking. The webhook worker handled its batch of 10 one after another, each waiting ~1 s for cross-region replication, with 10 workers per region: about 10 confirms/s per region. Batches that hit a replication spike ran past the 30 s Lambda timeout and waited for the 60 s SQS redelivery (p99 ~ 70 s). _Fix:_ process a batch in parallel; a confirm still waiting on replication is retried after 2 s (`ChangeMessageVisibility`) instead of 60 s; 20 receives before the DLQ.

**3. Failed seat attempts burned the table's write capacity.** Buyers pick random seats, so ~35,000 hold attempts per sale find the seat taken. Each one was a full transaction (block ownership check + seat + hold + nonce), and a cancelled transaction is still billed ~2 WCU per item, then replicated. Both tables averaged ~3,800–4,300 WCU/s over each storm minute, with 6,000–20,000 write throttles per minute, surfacing as `500 INTERNAL` on holds, and the replication backlog grew to 20–40 s. _Fix:_ an eventually consistent read of the seat first (a stale read can only cause a harmless failed transaction, as before), and DynamoDB throttling mapped to a retryable `503 BUSY` instead of 500.

**Also fixed: the checker said "0 throttles" while there were thousands.** DynamoDB metrics reach CloudWatch 1–3 min late, and the checker read them immediately, in one region only. It now reads both regions, waits until the run's last minute is published, and reports `null` rather than a false 0. Re-checking a bug-3 run now shows 19,140 write throttles.

### Honest caveats

- **Takeover was not exercised under load** (both regions stayed healthy). Region-kill drills are Sprint 5.
- **Not built in Sprint 4, moved to Sprint 5:** the **B1** (single-region) and **B3** (MRSC Mumbai + Singapore) baselines, the rebalancer (forwarding already gives G9 = 1,000 without it), and handing a slot back after recovery.
- B2 is a per-event `NAIVE` mode on the same table, not a separate stack: same code path minus ownership checks, fencing and replicate-before-confirm.
- The model is an executable spec; the deployed code is tested separately (11 DynamoDB Local escrow tests) and by these storms.

## Sprint 5: live region kill (Mumbai), 29 Nov 2026

**Setup:** 3 × c7g.xlarge Spot k6 runners; 15 buyers/s for 4 min (3,522 buyers) on a **3,000-seat** event, 50/50 block ownership, buyers split across `api-mum` and `api-hyd`. Clients fail over to the other regional endpoint on no answer or a 5xx (other than `BUSY`), as a real app would. Driver: `chaos/drill.ps1`. Timeline: kill Mumbai at 45 s (`chaos/kill-region.ts`: reserved concurrency 0 on all 6 Mumbai functions), restore at 125 s, then `scripts/hand-back.ts`. A 1 Hz watcher records the witness, both fences, both `/health` endpoints and Route 53. Report and graph: `chaos/report.ts`, built only from recorded data.

### Result

| Drill | Build                            | Hyderabad takes Mumbai's slot | First Mumbai seat sold by Hyderabad (RTO) | Seats sold twice | Confirmed / refunded | G1 / G2 / DB |
| ----- | -------------------------------- | ----------------------------- | ----------------------------------------- | ---------------- | -------------------- | ------------ |
| 1     | Sprint 4                         | before the kill ¹             | — ¹                                       | **0**            | 2,859 / 6            | ✅ ✅ ✅     |
| 2     | + continuous watch (ADR-0013)    | 68 s                          | **71 s**                                  | **0**            | 2,432 / 12           | ✅ ✅ ✅     |
| **3** | + serving-health gate (ADR-0014) | **31 s**                      | **34 s**                                  | **0**            | 2,700 / 15           | ✅ ✅ ✅     |

¹ Drill 1 never exercised the kill: Hyderabad had taken Mumbai's slot when the sale was armed, 7 minutes earlier (bug 1 below).

![Drill 3 failover graph](img/drill3-failover.svg)

Drill 3, seconds after the kill:

| Event                                              | s         |
| -------------------------------------------------- | --------- |
| Mumbai's fence lapses (its own writes stop)        | 20        |
| Hyderabad takes the slot (witness compare-and-set) | 31        |
| Hyderabad sells its first Mumbai seat              | 34        |
| Mumbai restored, comes back fenced                 | 80        |
| Hand-back: blocks returned → slot home             | 103 → 134 |
| Mumbai sells again                                 | 135       |
| All Route 53 checkers report Mumbai unhealthy      | 124       |

- **Zero double sales in every drill**, including seats that changed hands twice (Mumbai → Hyderabad → Mumbai) mid-sale. Time to ticket stayed at p50 2.4 s / p99 6.0 s, and there were 0 DynamoDB throttles.
- **RPO events: 6–15 orders per drill ended `REFUNDED`.** These buyers paid while their seat's region was going down; the order could not be confirmed safely, so the money went back automatically. No buyer was told "confirmed" for a seat that wasn't sold (`DB_everyConfirmedSeatIsSold`).
- **During the hand-back, nobody sells Mumbai's seats for ~30 s** (graph: between the purple line dropping and the orange line rising). This is by design: Hyderabad stops at once, and Mumbai only starts once its replica has every sale Hyderabad made (ADR-0012).
- **Route 53 alone is slow to fail over**: 3 failures × 30 s, then the checkers' vote, so ~2 min. Clients that fail over between the regional names don't wait for it; clients using `api.seatlock.link` would.

### Two bugs the drills found

**1. A new sale took over a healthy region (ADR-0013).** The takeover watcher kept its "lease unchanged since…" observation across sales. When the next sale was armed, Hyderabad's first check saw Mumbai's lease "unchanged for hours" and took the slot before Mumbai's lease loop had even started. Nothing was double sold (Mumbai fenced itself), but Mumbai sold nothing for the whole sale. _Fix:_ silence counts only while continuously watching, plus a one-minute start grace for a fresh watch. The fix only ever delays a takeover, so the model-checked safety carries over. A regression test reproduces the drill and fails on the old code.

**2. The lease proved the lease loop was alive, not that the region could sell (ADR-0014).** In drill 2, Mumbai's API was dead from the moment of the kill, but the lease invocation already running kept renewing for **45 s with 0 failures** (the IAM Deny the kill script also adds never reached it). In a real gray failure, like a bad API deploy, it would renew forever and strand half the seats. _Fix:_ the lease loop probes its own region's public `/health` (API Gateway → Lambda → DynamoDB) and stops renewing after 2 failed probes in a row. RTO fell from 71 s to 34 s.

### Honest caveats

- Three drills, one of each build: enough to find and fix the two bugs, not a distribution. The B1–B4 benchmark repeats runs.
- The kill is "cheap": Lambda concurrency 0, so the API answers 5xx quickly. A network partition (timeouts instead of errors) is the FIS drill, still to come.
- The sale didn't sell out (2,700 of 3,000 sold in 4 min), so G1 holds trivially here. G2 is what this drill tests, across both ownership changes.
