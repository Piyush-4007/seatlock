# ADR-0006: Seat model: epoch-keyed per-seat items in blocks; sharded counters for GA

**Status:** Accepted · 26 Nov 2026

## Context

Two sale types: **assigned seating** (buyer picks seat A7) and **general admission** (any of N places). Both need a single writer per item (ADR-0002), must avoid hot partitions under a flash crowd, and must let ownership move between regions (G9).

## Decision

- **Assigned seating:** one item per seat per ownership epoch, `PK = EVENT#<e>#BLOCK#<b>`, `SK = SEAT#<s>#E#<n>`. Seats are grouped in **blocks of 50** (tunable). Ownership is per block, per epoch.
  - Block partitioning spreads writes across many partition keys (one per block), so no single key takes the whole crowd.
  - Epoch in the sort key means a late write from a lost region can't overwrite a newer owner's write (design §5.7).
  - Multi-seat holds within a block are one `TransactWriteItems` (max 100 items); holds across blocks are split per owner.
- **General admission:** remaining capacity in **sharded counters** (`EVENT#<e>#GA`, `SHARD#<k>#E#<n>`), each shard owned like a block. A hold decrements a random owned shard with stock and retries another shard on failure.

## Alternatives

| Option                           | Why not                                                                                           |
| -------------------------------- | ------------------------------------------------------------------------------------------------- |
| One "seats left" counter item    | A single item tops out around 1,000 writes/s; the first bottleneck we expect to hit and fix in S3 |
| One item per seat without epochs | Takeover writes and late writes collide on the same item under last-writer-wins                   |
| Ownership per seat               | 10,000 ownership records to move on takeover; blocks make transfers cheap                         |

## Consequences

- ✅ Takeover/transfer cost is per block, not per seat; seat state is copied forward lazily.
- ⚠️ Reads must pick the newest epoch (`Limit 1`, newest first), slightly more work than a point `GetItem`.
- ⚠️ Block size trades contention (smaller = more parallel) against transfer granularity. Measured in S3/S4.
