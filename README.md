# Seatlock

**Flash-sale ticketing on AWS that sells from two regions at once and never sells a seat twice, even when a whole region dies mid-sale.**

Two AWS regions in India (Mumbai `ap-south-1`, Hyderabad `ap-south-2`) both take bookings for the same seats, on DynamoDB global tables, where concurrent writes normally resolve as _last writer wins_. Seatlock's **seat-escrow protocol** gives every block of seats exactly one writing region at a time (leases at a witness in a third region, fencing, epochs, replicate-before-confirm), so overselling is impossible by construction while both regions stay fast and either can take over from the other.

**Live site: [seatlock.link](https://seatlock.link)**, with a second-by-second replay of a region being killed mid-sale.

> The demo backend is hibernated to keep costs at zero; the site replays recorded data. Everything redeploys from code in about 45 minutes: [deploy-from-scratch.md](docs/runbooks/deploy-from-scratch.md).

![Tickets sold per design for 1,000 seats](docs/img/oversell.svg)

## Architecture

![Seatlock architecture](docs/img/architecture.svg)

- **Waiting room at the edge.** Buyers join a sharded queue and get a signed admission token. A CloudFront Function rejects unadmitted booking calls before they reach AWS compute.
- **Both regions sell.** Route 53 latency routing sends each buyer to the nearest healthy region. A hold on a seat owned by the other region is forwarded there.
- **One writer per seat.** Each seat write is a DynamoDB transaction that checks this region still owns the block and its fence is valid (it holds a live lease at the Singapore witness).
- **Payments are a saga.** Signed webhooks go through SQS; the order state machine makes duplicates no-ops; refunds run on Step Functions; a nightly reconciler proves every capture became a ticket or a refund.
- **Confirm only what a survivor can see.** A buyer is told "confirmed" only once the other region's replica shows the seat SOLD.

Design: [design.md](docs/design.md) · Why each service: [16 ADRs](docs/adr/README.md)

## Guarantees, measured

| #   | Guarantee                                                  | Result                                                                                                                       |
| --- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| G1  | No oversell: tickets ≤ capacity, including during failover | ✅ exactly 1,000 for 1,000 seats in every B4 run; history checker on every load test                                         |
| G2  | No seat sold twice                                         | ✅ **0** in every storm, region kill (×3), clock-skew and replication-lag drill, real AWS FIS replication pause and game day |
| G3  | No double charge under retries / duplicate webhooks        | ✅ chaos run: 1,000 orders, every webhook duplicated with new ids, 10 % dropped → max 1 capture per order                    |
| G4  | Every captured payment ends in a ticket or a refund        | ✅ reconciler: 0 orphans (902 captured = 902 tickets)                                                                        |
| G5  | Unpaid holds return to the pool within T + ε               | ✅ released 37.8 s after expiry (budget 70 s; one sample)                                                                    |
| G6  | Fair admission                                             | ✅ Spearman(join time, queue position) = 0.982 in a 6,587-buyer storm                                                        |
| G7  | Surviving region sells again after a region loss           | ✅ **RTO 26–34 s** (3 kill drills + game day)                                                                                |
| G8  | Cost published                                             | ✅ $324 per 1M bookings in a 6× oversubscribed storm; idle ≈ $0 (no servers)                                                 |
| G9  | No stranded seats when demand is all in one region         | ✅ 90/10 and 100/0 demand splits sold exactly 1,000                                                                          |

Every number links back to a run in [results.md](docs/results.md).

## Benchmark: the same storm against four designs

1,000 seats, ~6,200 buyers (0 → 250 buyers/s in 10 s, held 20 s), 3 runs each, medians:

| Design                                   | Tickets for 1,000 seats | Seat sold twice | Time to ticket p50 / p99 | Cost / 1M bookings |
| ---------------------------------------- | ----------------------- | --------------- | ------------------------ | ------------------ |
| B1 single region (Mumbai)                | 1,000                   | no              | 2.2 / 2.6 s              | $258               |
| B2 naive two-region (Mumbai + Hyderabad) | **1,099**               | **yes**         | 2.3 / 2.9 s              | $225               |
| B3 DynamoDB MRSC, seat claim only ¹      | 1,000                   | no              | 0.3 / 1.4 s ¹            | $118 ¹             |
| **B4 Seatlock (Mumbai + Hyderabad)**     | **1,000**               | **no**          | 4.8 / 11.0 s             | **$324**           |

¹ Lower bound: no queue, payment or confirm. MRSC can't include Hyderabad, has no transactions or TTL, and puts Singapore in every write's path.

**The trade-off:** two-region safety costs about 2.6 s more per ticket (replicate-before-confirm) and 26 % more per booking than one region, and keeps selling when a region dies.

## Failover

![Failover timeline](docs/img/failover.svg)

Mumbai is killed mid-sale under load. Its lease loop notices its own API is down and stops renewing; its fence lapses at 20 s, so it can't write even if half-alive; at 31 s Hyderabad takes the slot at the witness and from 34 s sells Mumbai's seats. Hand-back after recovery is two-phase and waits until Mumbai's replica has every sale Hyderabad made. Runbook: [region-kill.md](docs/runbooks/region-kill.md).

The drills found **5 real bugs**, each fixed with an ADR and a regression test (e.g. a lease that proved the lease loop was alive, not that the region could sell: ADR-0014).

## Demo

_3-minute video: coming with the showcase site._

## Run it yourself

```powershell
git clone https://github.com/Piyush-4007/seatlock; cd seatlock
pnpm install
pnpm lint; pnpm typecheck; pnpm test; pnpm synth        # unit + property tests on DynamoDB Local, cdk-nag
```

Deploying needs an AWS account and a domain: [deploy-from-scratch.md](docs/runbooks/deploy-from-scratch.md) (≈ 45 min). Load tests: [load-test.md](docs/runbooks/load-test.md). Back to idle: [teardown.md](docs/runbooks/teardown.md).

## Well-Architected and security

- [Well-Architected review](docs/well-architected.md): each pillar, what's built, what changes at 10×.
- [Security](docs/security.md): separate account with an SCP (region allow-list, no access keys), GitHub OIDC deploys with no keys, one least-privilege role per function, cdk-nag gate in CI, HMAC admission tokens checked at the edge and in Lambda, signed time-boxed webhooks.
- **Audited with [Cleave](https://github.com/Piyush-4007/Cleave)**, my own AWS attack-path scanner. It found that CDK's default bootstrap made every deploy role admin-equivalent. I replaced `AdministratorAccess` with a scoped execution policy and a permissions boundary on all 29 roles, and the re-scan shows **0 certain paths to admin** from inside the account, down from 5 ([details](docs/security.md#8-attack-path-scan-cleave)).

## Stack

TypeScript · AWS CDK · Lambda (ARM64) · API Gateway HTTP API · DynamoDB global tables · SQS · Step Functions · EventBridge Scheduler · CloudFront + Functions + KeyValueStore · Route 53 · Secrets Manager · AWS FIS · CloudWatch / X-Ray · k6 · GitHub Actions (OIDC)

## Repo layout

```
infra/        CDK app: 13 stacks (data, regional ×2, witness, edge, site, audit, mock gateway, test-only stacks)
services/     booking service (Lambda handlers, escrow protocol, saga) + shared code
mock-gateway/ payment gateway double with fault injection
loadtest/     k6 scripts, runner driver, history checker, cost model, benchmark
chaos/        region kill, skew/lag hooks, drill driver and reports
docs/         design, ADRs, results, runbooks, Well-Architected, security
site/         showcase site (static; deployed by the Seatlock-Site stack)
```

## License

[MIT](LICENSE)

---

Built by Piyush Singh. Not affiliated with AWS.
