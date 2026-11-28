# ADR-0010: A third-region witness for leases, and a model-checked escrow protocol

**Status:** Accepted · 28 Nov 2026 · fence check amended by [ADR-0011](0011-fence-out-of-transactions.md)

## Context

With only two regions, Hyderabad cannot tell "Mumbai died" from "the link between us broke". If it takes over in the second case, both regions sell the same seats (split-brain). If it never takes over, a region failure stops the sale (G7).

The v2 protocol in design.md §5 was written before any of this was tested. Sprint 4 built it and an executable model of it, and the model changed the design.

## Decision

1. **Witness (referee) in a third region:** a single-region DynamoDB table in Singapore (`seatlock-witness`). Each selling region's slot has a lease item `{holder, epoch, rvn}`.
   - **Renew** every 4 s with a conditional write (`holder = me AND epoch = mine`), then publish `FENCE#<region>.valid_until = sendTime + 15 s − 2 s` in the regional table.
   - Every seat-writing transaction carries `ConditionCheck valid_until > now`: a region that can't reach the witness stops writing by itself.
   - **Takeover:** the peer remembers the last `rvn` it saw and when (its own clock). After 15 s + 5 s of no change, it does a compare-and-set on exactly that `rvn` (holder := me, epoch + 1), then writes block ownership at epoch n+1. Only elapsed time on one clock is compared.
   - The lease Lambda runs only while a sale is armed (idle cost ≈ 0).
2. **Replicate-before-confirm, corrected:** a buyer is told CONFIRMED only when the peer replica shows the order and seats SOLD **and the peer still names this region as the block's owner at that epoch**. If the block has moved, the order is refunded.
3. **Degraded confirm (peer unreachable), corrected:** allowed only if I hold the peer's slot **and my own slot**, my fence is valid, and my own view still has me owning the block at the sale's epoch.
4. **Epoch-keyed seat records** with lazy copy-forward; release/confirm never write an older epoch.

## What the model found (services/booking/test/escrow.model.test.ts)

The model simulates two regions with their own replicas, async last-writer-wins replication by the writer's clock, crashes, partitions, witness isolation and skewed clocks, with each region running its background loops every tick.

| Variant                                                    | Result                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------- |
| Full protocol, ±500 ms skew, 5,000 runs                    | ✅ 0 double sales (~10.9k confirmations, ~6.7k takeovers exercised) |
| Full protocol, ±30 s skew, 5,000 runs                      | ✅ 0 double sales                                                   |
| "Peer dead" judged from replicated heartbeats (no witness) | ❌ double sale in 4 runs (split-brain)                              |
| Tell the buyer before the peer has the write               | ❌ 15 runs                                                          |
| v1 confirm without the peer-epoch check                    | ❌ 9 runs                                                           |
| One seat record for all epochs, clocks off by up to 30 s   | ❌ after 23,001 runs (skew −23 s)                                   |

**Two bugs in my first design**, both found by the model and fixed before deployment:

1. **v1 replicate-before-confirm** only asked "does the peer see my sale?". A region that sold, died before replicating, was taken over (and the survivor resold), then recovered, saw its late write arrive at the peer and confirmed a second buyer. Fix: also require "the peer still sees me as the owner at this epoch".
2. **v1 degraded rule** ("I hold the peer's slot") confirmed a stale sale in a double-failure sequence (B sells and crashes; A takes over and confirms; B recovers; A goes dark; B takes over A). Fix: also require my own slot, a valid fence and local block ownership at the sale's epoch.

**Two things the model showed I had overstated:**

- **Epoch-keyed records are not needed at realistic clock skew.** The 20 s takeover wait already orders the survivor's writes after any late write under last-writer-wins. Epochs only matter when skew can exceed the takeover delay. They stay in, as defence in depth against unbounded skew.
- **The witness is mainly about availability, not safety.** With the epoch check, replicate-before-confirm is safe even without a witness. But then a survivor can never confirm while the peer is dead (G7 fails). Any "peer looks dead" rule without a referee is exactly what produces split-brain.

## Alternatives

| Option                                         | Why not                                                      |
| ---------------------------------------------- | ------------------------------------------------------------ |
| Heartbeats replicated through the global table | Split-brain under partition (model: double sale in 4 runs)   |
| DynamoDB MRSC                                  | Can't include Hyderabad; no transactions/TTL (ADR-0002)      |
| Witness in us-east-1                           | Works, but ~220 ms from India vs ~60 ms for Singapore        |
| A third full selling region (quorum of 3)      | Triples cost; the referee only needs a few writes per second |

## Consequences

- ✅ Safety holds under crashes, partitions and skewed clocks in 10,000 model runs; each mechanism is shown necessary.
- ⚠️ If the witness region is unreachable, both regions self-fence and the sale pauses: safety over availability.
- ⚠️ The model is an executable spec, not the deployed code. The deployed code is tested separately (10 DynamoDB Local escrow tests) and live (Sprint 4 storms, Sprint 5 region-kill drills).
- ⚠️ Handing a slot back to a recovered region is an operator step, not automatic (Sprint 5).
- ⚠️ "One hold per admission" holds within a region only: nonce records are per region, so one admission can hold once in each region.
- ⚠️ General-admission shards are forwarded between regions but not adopted on takeover (design §5.10 #3 stays open).
