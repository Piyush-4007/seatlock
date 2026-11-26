# Seatlock

**Multi-region flash-sale ticketing on AWS that never oversells a seat, even when a whole region is lost mid-sale.**

> 🚧 Work in progress: Sprint 0 (foundations). Measured results, the architecture diagram and the benchmark table land here as they are produced. No number appears in this README unless it was measured.

## The problem in one paragraph

Selling the same 10,000 seats from two AWS regions at once (Mumbai `ap-south-1` and Hyderabad `ap-south-2`) means using DynamoDB global tables in eventually consistent mode, where concurrent writes to the same item resolve as _last writer wins_. Two buyers in two regions can both "win" the last seat. Seatlock's **seat-escrow protocol** gives every seat exactly one writing region at a time (with leases, fencing epochs, cross-region forwarding and rebalancing), so overselling is impossible by construction, while both regions stay low-latency and either can take over if the other dies.

## Guarantees (each one is measured, not assumed)

| #   | Guarantee                                                            |
| --- | -------------------------------------------------------------------- |
| G1  | No oversell: confirmed tickets ≤ capacity, including during failover |
| G2  | No seat sold twice                                                   |
| G3  | No double charge, however many retries / duplicate webhooks          |
| G4  | Every captured payment ends in a ticket or a refund                  |
| G5  | Unpaid holds return to the pool within T + ε                         |
| G6  | Waiting-room admission is roughly first-come-first-served            |
| G7  | Surviving region keeps selling after a region loss (measured RTO)    |
| G8  | Idle cost ≈ $0; cost per 1M bookings published                       |
| G9  | No stranded seats: no seat unsold while a buyer anywhere is waiting  |

## Design

- [Design doc](docs/design.md): guarantees, data model, the escrow protocol, failure table
- [Architecture decision records](docs/adr/README.md): why each AWS service, and what it beat

## Stack

TypeScript · AWS CDK · Lambda · API Gateway (HTTP) · DynamoDB global tables · SQS · EventBridge Scheduler · Step Functions · CloudFront · Route 53 · CloudWatch / X-Ray · GitHub Actions with OIDC (no access keys)

## Repo layout

```
infra/       CDK app (bootstrap OIDC role, regional stacks; more per sprint)
services/    Lambda code (from Sprint 1)
scripts/     helper scripts
.github/     CI: lint · typecheck · test · synth, then OIDC deploy on main
```

## Develop

```bash
pnpm install
pnpm lint && pnpm typecheck && pnpm test && pnpm synth
```

---

Built by Piyush Singh. Not affiliated with AWS.
