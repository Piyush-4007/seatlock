# ADR-0002: DynamoDB global table (MREC) with seat escrow

**Status:** Accepted · 26 Nov 2026

## Context

Both Indian regions must accept writes at local latency, survive the loss of either region, and never sell a seat twice (G1, G2, G7). DynamoDB global tables offer two consistency modes:

- **MREC** (multi-Region eventual consistency): any region writes; asynchronous replication; conflicts resolve as last writer wins. Available in Mumbai and Hyderabad. Supports transactions (ACID within a region) and TTL.
- **MRSC** (multi-Region strong consistency): writes are agreed across regions; RPO 0. Since 23 Sep 2026 supported in 15 regions **including Mumbai and Singapore, but not Hyderabad**. Requires exactly three regions (or two replicas + a witness). **No transactions, no TTL, no LSIs**; consistency mode fixed at creation.

## Decision

Use an **MREC global table (Mumbai + Hyderabad, on-demand, PITR on)** and make conflicts impossible with the **seat-escrow protocol** (docs/design.md §5): one writer per seat per epoch, leases with self-fencing, epoch-keyed items, replicate-before-confirm, forwarding and rebalancing.

## Alternatives

| Option                               | Why not (and how it's still used)                                                                                                                                                          |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| MREC, any region writes any seat     | Oversells. Built anyway as **baseline B2** to prove the failure                                                                                                                            |
| MRSC (Mumbai + Singapore + witness)  | Correct, but can't include Hyderabad, puts a non-Indian region in every write's critical path, no transactions for multi-seat holds, no TTL. Built as **baseline B3**, the fair comparison |
| Aurora DSQL                          | Not available in Hyderabad (checked 26 Nov 2026); new engine and pricing model                                                                                                             |
| Aurora/RDS with cross-region replica | Always-on cost; failover promotes a replica (minutes) and writes go to one region only                                                                                                     |
| ElastiCache/Redis for seat counters  | Always-on cost; durability story for money-adjacent state is weaker                                                                                                                        |

## Consequences

- ✅ Local-latency writes in both Indian regions, with `TransactWriteItems` for atomic multi-seat holds.
- ✅ The design is the project's contribution; the B1–B4 benchmark measures it against the obvious options.
- ⚠️ Correctness now depends on our protocol, not the database. Mitigation: fast-check model with injected replication delay, partitions and clock skew; history checker on every run; chaos drills.
- ⚠️ Relies on bounded clock skew (Amazon Time Sync) for lease expiry. Measured, and the failure point is documented.
- **Revisit if:** MRSC adds Hyderabad _and_ transactions/TTL, at which point B3 becomes "same regions" and the comparison is purely latency/cost.
