# Well-Architected review

Seatlock against the six pillars of the AWS Well-Architected Framework: what is built and measured now, and what would change at 10× scale or in a real business. Numbers come from [results.md](results.md).

## 1. Operational excellence

**Now**

- Everything is code: 11 CDK stacks, one `config.ts`, no console-only resources (except the one-time account setup: SCP, budget, domain).
- Every push to `main` runs lint, format check, typecheck, unit + property tests against DynamoDB Local, `cdk synth` with cdk-nag, then deploys both regions over OIDC. Each region reports its deployed git SHA on `/health`.
- 16 ADRs record why each choice was made and what it beat; 5 of them (0011, 0013–0016) were written after a live storm or drill broke something.
- Runbooks for deploy, teardown, region drill and load test ([runbooks/](runbooks/)); the region drill has been run 3× plus a game day with every fault at once.
- Structured JSON logs, X-Ray tracing on every function, custom `Seatlock/*` metrics, alarms on the money invariants.

**At 10×**

- A CloudWatch dashboard and alarm actions to a pager (SNS → on-call), not just console alarms.
- Game days on a schedule, with FIS templates for every failure in the failure table, not only replication pause.
- Canary deploys (Lambda aliases + CodeDeploy) one region at a time, with automatic rollback on alarm.

## 2. Security

Full detail in [security.md](security.md).

**Now**: separate account under an organization; SCP region allow-list and a ban on access keys; GitHub OIDC with immutable subjects, deploy role can only assume CDK roles; one least-privilege role per function; cdk-nag gate in CI; HMAC admission tokens checked at the edge and again in Lambda; signed, time-boxed webhooks; secrets replicated to both regions; deletion protection + PITR on every table. An attack-path scan (Cleave) found CDK's default admin execution role; it is now a scoped policy plus a permissions boundary on every role (0 certain paths to admin after the fix), with a multi-region CloudTrail trail and EBS encryption by default.

**At 10×**: AWS WAF with rate-based and bot rules; Shield Advanced for a high-profile on-sale; customer-managed KMS keys; secret rotation with dual-key windows; dev/test/prod in separate accounts; GuardDuty and Security Hub across the organization.

## 3. Reliability

**Now**

- Two active selling regions (Mumbai, Hyderabad) and a lease witness in a third (Singapore). Route 53 latency records with health checks drop a dead region from DNS.
- The escrow protocol keeps G1/G2 (no oversell, no seat sold twice) through region kills, clock skew up to the documented bound, replication lag and a real AWS FIS replication pause: **0 double sales in every run**.
- Measured RTO for a region kill mid-sale: **26–34 s** (3 drills + game day). The game day confirmed 2,156 orders with 0 double sales; buyers whose seat couldn't be confirmed were refunded automatically (36, every one accounted for).
- Retries everywhere are idempotent: client `Idempotency-Key`, conditional state transitions, SQS with DLQs, Step Functions retries for refunds, a nightly reconciler that re-drives anything stale.
- Model-checked protocol: a randomized model test with crashes, partitions and ±30 s skew found 2 design bugs before any code shipped (ADR-0010).

**At 10×**

- A third selling region for N+1 capacity (the protocol generalises: one owner per block per epoch).
- Automated hand-back after recovery (today it's a runbook step, by design: ADR-0012).
- Route 53 Application Recovery Controller for an operator-controlled failover switch.

## 4. Performance efficiency

**Now**

- Serverless end to end: Lambda (ARM64), HTTP API, DynamoDB on demand, SQS. Nothing to size before a sale.
- The waiting room sheds load at CloudFront (edge function + KeyValueStore) before it costs anything; event pages are cached 5 s at the edge.
- Hot-key hunt in Sprint 3: moving queue shards from the sort key to the partition key took the same storm from 1,179 to **5,135 tickets (4.4×)**, with 2,188 queue joins/s and 489 holds/s at peak.
- Under the B1–B4 storm (~6,200 buyers, 1,000 seats), Seatlock's median wait for a confirmed ticket is **4.8 s** (single region: 2.2 s). The extra time is replicate-before-confirm, which is what makes a region loss safe.

**At 10×**

- DynamoDB **warm throughput** pre-set before an on-sale (the measured ceiling was the table's 4,000 WCU/s warm level), or provisioned capacity with auto scaling for predictable events.
- Global Accelerator in front of the regional APIs for faster, anycast failover than DNS TTLs.
- Provisioned concurrency on the API function for the first seconds of a sale.

## 5. Cost optimisation

**Now**

- Idle ≈ $0 by design: no servers, no NAT, no provisioned capacity. Fixed costs are the Route 53 hosted zone, health checks and the minute-by-minute lease loop.
- Cost per 1M bookings, from measured CloudWatch usage × Mumbai list prices, same storm for every design:

  | Design                          | Cost per 1M bookings                             |
  | ------------------------------- | ------------------------------------------------ |
  | B1 single region                | $258                                             |
  | B2 naive two-region (oversells) | $225                                             |
  | B3 MRSC, seat claim only        | $118 (lower bound: no queue, payment or confirm) |
  | **B4 Seatlock**                 | **$324**                                         |

  Two-region safety costs about **26 % more per booking** than one region.

- Test infrastructure (k6 spot runners, FIS, the B3 baseline) lives in separate stacks that are deleted after every session. The whole project ran on credits under a $100 budget.

**At 10×**

- Provisioned DynamoDB + reserved capacity for scheduled on-sales.
- Compute Savings Plans once a steady base load exists.
- Cut the biggest line item: confirm-path reads of the peer replica could be batched per order instead of per seat.

## 6. Sustainability

**Now**: ARM64 (Graviton) for every Lambda and the load runners; nothing runs between sales; scale-to-zero on every tier; two Indian regions close to the buyers, so traffic doesn't cross continents.

**At 10×**: pick regions with lower-carbon grids where latency allows; delete test histories sooner (today 90 days); measure with the AWS Customer Carbon Footprint Tool.

---

Built by Piyush Singh. Not affiliated with AWS.
