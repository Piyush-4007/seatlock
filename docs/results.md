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

Not yet measured: throughput, latency percentiles, cost per booking (Sprint 3 load tests).
