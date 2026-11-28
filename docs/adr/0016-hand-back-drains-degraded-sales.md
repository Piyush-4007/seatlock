# ADR-0016: Hand-back waits for the holder's own sales, not only the returned blocks

**Status:** Accepted · 29 Nov 2026

## Context

The protocol model runs with a fresh random seed on every test run. On 29 Nov one ±30 s run failed after 173 scenarios (seed 466946745). fast-check shrank it to 40 steps with **zero** clock skew:

1. Mumbai (A) is down. Hyderabad (B) takes Mumbai's slot.
2. B sells one of its **own** seats and confirms it **DEGRADED**. That's allowed (ADR-0010): the peer is dead to B, B holds both slots and its fence is valid. But the sale exists only in B's replica so far.
3. B hands Mumbai's slot back. The hand-back's replication gate (ADR-0012) checked only the **returned** blocks, so it passed.
4. B crashes before that write replicates. A takes B's slot 20 s later, adopts the seat, copies it forward from its own replica (which lacks B's sale) and sells it again.

Each mechanism was model-checked on its own. This interleaving only became reachable once the hand-back existed: before it, a region whose slot had been taken could never sell again, so it could never get far enough to take the other region's slot and resell.

## Decision

The hand-back gives the slot back only when the peer's replica has, in addition to everything about the returned blocks, **every seat SOLD in the holder's own blocks**.

- **Model:** the hand-back gate `DRAIN_ALL` (every write the holder made has reached the peer). The old gate is kept as the deterministic regression `DEGRADED_HANDBACK_CX`, which must fail with it and pass with the fix.
- **Code (`escrow/handback.ts`):** returned blocks are drained completely, as before. For the holder's own blocks, it snapshots its SOLD seats and reads the peer about 2 s later, so sales still being made don't turn the check into a moving target. Every snapshot sale must be SOLD for the same order at the peer. Holds don't matter: a resold hold ends in the block-moved refund.

## Evidence

- The full protocol passed **50,000 runs per skew bound** (~25,000 hand-backs, ~145,000 takeovers) and then a 1,000,000-run search. All six ablations still find their double sale.
- The integration test `hand-back waits until my OWN sold seats are at the peer` uses a peer replica that lacks one of the holder's own sales: the hand-back waits, and completes once the sale arrives.

## Residual risk (documented, not modeled)

In the model the hand-back is atomic. In the code, a DEGRADED confirm could land between the snapshot and the witness compare-and-set. That needs the peer to be reachable yet not show the sale for 8 s (the DEGRADED fallback), during an operator-triggered hand-back, and the holder to die before that write replicates. That is the ordinary RPO window of an MREC table on a total region loss, and the drills found no such case.

## Lesson

A model that keeps exploring with fresh seeds keeps paying off: this bug was found by a routine test run, two days after the hand-back passed 40,000 runs with a fixed number of samples. CI keeps the random seed on purpose.
