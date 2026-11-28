# Seatlock design

Status: **v1, Sprint 0** (26 Nov 2026). The protocol in §5 is the hypothesis. Sprints 1–5 build it, try to break it (property tests, history checker, chaos drills) and record what changed. Anything marked **OPEN** must be closed by a test before the sprint that depends on it.

## 1. Problem

Sell a fixed set of seats (e.g. 10,000) to a much larger crowd (e.g. 500,000) arriving at the same moment, from **two Indian AWS regions at once** (Mumbai `ap-south-1`, Hyderabad `ap-south-2`), so that:

- buyers in either region get low-latency writes,
- the sale continues if a whole region is lost,
- and no seat is ever sold twice.

## 2. Why the obvious designs don't work

| Design                                                        | What goes wrong                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **One region**                                                | Correct, but a region outage stops the sale. (Baseline **B1**.)                                                                                                                                                                                                                                                                                                                  |
| **DynamoDB global table, both regions write any seat (MREC)** | Replication is asynchronous and conflicts resolve as _last writer wins_. Two regions can both pass `status = AVAILABLE` on the last seat before either write replicates, so both sell it. (Baseline **B2**, built on purpose to show the oversell.)                                                                                                                              |
| **DynamoDB multi-Region strong consistency (MRSC)**           | Correct, but: Hyderabad is not a supported region (Mumbai is, since 23 Sep 2026), so a third non-Indian region (e.g. Singapore) or a witness sits in the write path; **no transactions** (atomic multi-seat holds); **no TTL**; every write pays a cross-region consensus round trip; the mode can't be changed after creation. (Baseline **B3**: Mumbai + Singapore + witness.) |
| **Aurora DSQL**                                               | Not available in Hyderabad; adds a new engine with its own concurrency model. Recorded as an alternative in ADR-0002.                                                                                                                                                                                                                                                            |

Seatlock (**B4**) keeps MREC replication between Mumbai and Hyderabad and makes conflicts impossible by **giving every seat exactly one writer at a time**.

## 3. Guarantees

| #   | Guarantee                                                                                         | Measured by                                         |
| --- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| G1  | **No oversell**: confirmed tickets ≤ capacity, always, including during and after a region outage | History checker, every run                          |
| G2  | **No seat sold twice**                                                                            | History checker                                     |
| G3  | **No double charge**: ≤ 1 capture per order under retries, duplicate and reordered webhooks       | Fault-injection tests + reconciler                  |
| G4  | **No lost money**: every captured payment ends in a ticket or a refund                            | Reconciler: 0 orphans                               |
| G5  | **Holds expire** within T + ε (T = 5 min)                                                         | Hold-release latency metric                         |
| G6  | **Fair admission**: admitted roughly in arrival order                                             | Rank correlation, queue position vs admission order |
| G7  | **Survives region loss**: the survivor sells again within a measured RTO                          | Region-kill drills                                  |
| G8  | **Bounded cost**: idle ≈ $0; cost per 1M bookings published                                       | Cost Explorer (linked account) + per-request model  |
| G9  | **No stranded seats**: no seat stays unsold while a buyer in either region is waiting             | Skewed-demand runs (90/10, 100/0)                   |

G1, G2 and G9 are the protocol's job. G3–G5 are the booking saga's job. G6 is the waiting room's. G7–G8 are the architecture's.

## 4. Data model (single table `seatlock`, DynamoDB global table, MREC)

Keys are built in one module (`services/shared/keys.ts`). Epoch numbers are zero-padded (`E#000042`) so they sort correctly.

| Entity           | PK                    | SK                | Main attributes                                                               | Written by                                                   |
| ---------------- | --------------------- | ----------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Event            | `EVENT#<e>`           | `META`            | name, capacity, sale_open_at, mode (`SEATED` / `GA`)                          | organiser script                                             |
| Block ownership  | `EVENT#<e>`           | `BLOCK#<b>#E#<n>` | owner_region, epoch n, created_by, reason (`INITIAL`/`TRANSFER`/`TAKEOVER`)   | the owner of epoch n−1 (transfer) or the survivor (takeover) |
| Seat state       | `EVENT#<e>#BLOCK#<b>` | `SEAT#<s>#E#<n>`  | status (`AVAILABLE`/`HELD`/`SOLD`), hold_id, order_id, written_at             | **only** the owner of block b in epoch n                     |
| Hold             | `HOLD#<h>`            | `META`            | event, seats[], block, epoch, buyer, region, expires_at, `ttl`                | owning region                                                |
| Order            | `ORDER#<o>`           | `META`            | hold_id, state (§6), payment_intent, confirmed_mode (`REPLICATED`/`DEGRADED`) | region that created the hold                                 |
| Payment event    | `PAYEVT#<id>`         | `META`            | gateway event id, type, received_at (dedupe)                                  | webhook worker                                               |
| Lease            | `LEASE#<region>`      | `EVENT#<e>`       | epoch, renewed_at, expires_at                                                 | **only** that region                                         |
| Idempotency      | `IDEM#<key>`          | `META`            | status, response snapshot, `ttl`                                              | any region (key embeds region)                               |
| Queue shard      | `QUEUE#<e>`           | `SHARD#<k>`       | counter, admitted_up_to                                                       | waiting room                                                 |
| GA counter shard | `EVENT#<e>#GA`        | `SHARD#<k>#E#<n>` | remaining                                                                     | owner of that shard in epoch n                               |

**Reading a seat** = query `PK = EVENT#<e>#BLOCK#<b>`, `begins_with(SK, SEAT#<s>#)`, newest first, limit 1. The highest epoch wins. Older epochs are history.

GSI1 (`gsi1pk = HOLDEXP#<region>#<minute>`, `gsi1sk = expires_at`) lets the sweeper find expiring holds without a scan.

## 5. The escrow protocol (v2)

### 5.1 Single writer per seat

- Seats are grouped in **blocks** (default 50 seats). Each block has exactly one **owner region per epoch**.
- A region writes a seat item **only** for blocks it owns, and **only** under the current epoch: every hold/sale is a `TransactWriteItems` with a `ConditionCheck` on the block-ownership item (`owner_region = :me`) plus the seat condition (`status = AVAILABLE`, or attribute not present at this epoch with the older epoch reading AVAILABLE).
- One writer per (seat, epoch) item means last-writer-wins never has two competing writers on the same item. **This is what makes G1/G2 hold on an eventually consistent table.**

### 5.2 Forwarding: ownership decides who writes, not who can buy

Any region accepts any buyer. A hold on a seat in a block owned by the other region is forwarded to the owner (signed cross-region call, target +20–40 ms) and written there. Buyers are never limited to their own region's stock.

### 5.3 Rebalancing and end-of-sale consolidation (G9)

- Initial split follows expected demand (e.g. 60/40), in blocks.
- When a region's free stock in owned blocks falls below a threshold, or its forwarded-request rate is high, it asks the owner for blocks. **Only the current owner writes the transfer** (new ownership item at epoch n+1, owner = requester).
- When total remaining stock < 2% of capacity, all remaining blocks move to the region with the most waiting buyers.

### 5.4 Leases and self-fencing

- Each region renews `LEASE#<region>` every L/3 (L starts at 10 s). Only that region writes its lease.
- Every write path checks the region's own lease first. **A region whose lease has expired by its own clock stops writing**, even if it is alive but cut off. This prevents split-brain.

### 5.5 Takeover after a region loss

- The survivor waits until `last_seen_lease.expires_at + max_skew + replication_margin`.
- It then writes, for each block of the lost region, a new ownership item at epoch n+1 with itself as owner (`reason = TAKEOVER`).
- Seat state is **copied forward lazily**: the first write to a seat in epoch n+1 reads the newest older-epoch item and carries SOLD forward as SOLD. A HELD seat is treated as held until its `expires_at`.

### 5.6 Replicate-before-confirm

Holds are local and fast. The **final confirmation shown to a buyer** waits until the SOLD item is readable in the peer region's replica (poll with a timeout; payment already takes seconds, so this is hidden).

- So everything a buyer was told is confirmed is visible to a survivor before it takes over.
- If the peer is down, the region that owns the block (after takeover, the only writer) confirms with `confirmed_mode = DEGRADED`. That's safe because no second writer exists.

### 5.7 Late writes from a lost region

A lost region may have committed writes that replicate only after it recovers. They land on **epoch-n** items and can't overwrite the survivor's **epoch-n+1** items. Any such write belongs to an order that was never confirmed (§5.6), so the reconciler resolves it: seat the buyer if stock remains, otherwise refund (G4). These are counted as **RPO events**.

### 5.8 Recovery

A recovered region starts as a non-owner, reads current ownership, and only writes for blocks transferred back to it.

### 5.9 Assumptions (stated, then measured)

| Assumption                                                                                      | How it's checked                                                                                    |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Clock skew between regions ≤ `max_skew` (start: 1 s; Amazon Time Sync is typically far tighter) | Measured from EC2 runners in both regions with chrony; skew-injection drill shows the failure point |
| Replication lag p99 well below the takeover margin                                              | CloudWatch `ReplicationLatency` under load                                                          |
| The peer-replica read in §5.6 sees a write only after it is durable there                       | DynamoDB semantics; validated by the history checker                                                |

### 5.10 As built in Sprint 4 (supersedes parts of 5.4–5.6)

- **Leases live at a witness** in a third region (Singapore), not in the regional tables: renew with a conditional write every 4 s, publish `FENCE#<region>`, and check it on the region's own clock before every seat write, with at least 1.5 s of lease left (not inside the transaction: ADR-0011). Takeover is a compare-and-set on the peer's unchanged `rvn` after 15 s + 5 s of continuous watching, with a one-minute start grace for a fresh watch (ADR-0010, ADR-0013). A region renews only while its own public `/health` answers (2 failed probes in a row stop renewals), so a region whose API is dead loses its slot even if its lease loop is fine (ADR-0014).
- **Replicate-before-confirm also checks the peer's view of block ownership**: the peer must still name this region as owner at the sale's epoch, else refund.
- **Hand-back** after recovery is two-phase: return the blocks at epoch n+1, then give the witness slot back only once the home replica has every ownership and seat item for them (ADR-0012).
- **Degraded confirm** requires holding the peer's slot _and_ my own, a valid fence, and local block ownership at the sale's epoch.
- **Forwarding**: holds go to the block owner; hold/order calls run in the hold's region (one hop). Queue shards are disjoint per region.
- **Protocol model** (`services/booking/test/escrow.model.test.ts`) checks all of this under crashes, partitions and ±30 s clock skew; it found two bugs in v1 and showed each mechanism is necessary (ADR-0010).

Still open: handing a slot back to a recovered region (operator step, Sprint 5); GA shard adoption on takeover; one-hold-per-admission is per region.

## 6. Booking flow and order state machine

```
join queue → admitted (signed token) → POST /holds (idempotent) → hold (5 min)
→ POST /orders → payment intent → webhook (via SQS, deduped) → confirm (replicate-before-confirm) → ticket
```

Order states (each transition is a conditional update on the current state, so duplicates and reordering are no-ops):

```
PENDING_PAYMENT ─paid→ PAID ─seats SOLD→ CONFIRMING ─peer sees SOLD→ CONFIRMED
       │                 └─hold expired / seat gone→ REFUND_REQUESTED → REFUNDED
       └─hold expired, no payment→ EXPIRED (intent cancelled)
```

Refunds run on Step Functions (ADR-0004). The reconciler checks every capture → ticket or refund (G4), and re-drives any stale capture it finds (ADR-0008).

**Settle before release (Sprint 2).** Before a hold is released (expiry or buyer cancel), its order is settled with the gateway first: cancel the intent; if the gateway says it was already captured, apply the capture (confirm). So a lost `payment.captured` webhook is caught at expiry, and an intent can't be paid after its seats are back on sale.

**Where a refund can still happen** (single region): only when a hold is released _without_ settlement, which is a bug in one region or the takeover path of Sprint 4. The delivery-chaos property test forces exactly this case.

## 7. Failure table

| Failure                                      | Expected behaviour                                                | Guarantee  | Tested in |
| -------------------------------------------- | ----------------------------------------------------------------- | ---------- | --------- |
| Client retries `POST /holds` after a timeout | Same hold returned (idempotency key)                              | G1, G3     | S1        |
| Duplicate / reordered / late webhook         | No-op after the first; state machine ignores out-of-order         | G3         | S2        |
| Webhook never arrives                        | Sweeper polls gateway at hold expiry → cancel or proceed          | G3, G4     | S2        |
| Lambda crash mid-flow                        | Retry resumes from persisted order state                          | G3, G4     | S2        |
| Hot counter partition                        | Shards spread writes                                              | G6, perf   | S3        |
| Mumbai dies mid-sale                         | Hyderabad self-promotes after lease + margins; Mumbai self-fences | G1, G2, G7 | S5        |
| Mumbai partitioned but alive                 | Mumbai stops writing at lease expiry by its own clock             | G1, G2     | S5        |
| Mumbai recovers, late writes replicate       | Land on old epoch; reconciler refunds/seats                       | G2, G4     | S5        |
| Clock skew beyond bound                      | Documented failure point, far above measured skew                 | G1         | S5        |
| Demand 100% in one region                    | Forwarding + rebalancing + consolidation                          | G9         | S4        |

## 8. What is deliberately out of scope

Real payments, mobile apps, recommendations/ML, resale, multi-tenant organiser billing, a rich UI. See ADRs for each "why not".
