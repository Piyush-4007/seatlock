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

Not yet measured: throughput, latency percentiles, cost per booking (Sprint 3 load tests).
