# ADR-0015: Fast block adoption, and a hand-back that can race it

**Status:** Accepted · 29 Nov 2026

## Context

After a takeover, the survivor's lease loop adopts the lost region's blocks: one ownership item at epoch n+1 per block (ADR-0010). The first skew drill (Sprint 5, Mumbai's lease loop cut off from the witness) showed three problems with how that was done:

1. **It walked every ARMED item ever written**, including sales that ended days ago: 500+ sequential transactions, about a minute.
2. **It ran inside the lease loop iteration**, so for that minute the survivor didn't renew **its own** lease. Its fence would lapse and it would stop selling its own seats too: one region's outage briefly taking down the other.
3. **The operator's hand-back raced it.** The hand-back started while adoption was still running. Both wrote the same epoch n+1 items, the hand-back's transaction was cancelled, and the script crashed. Worse, adoption still running after the hand-back's phase 1 could re-take blocks that had just been returned.

None of these is a safety problem: every block still has one owner per epoch, and replicate-before-confirm's block-moved check refuses confirms on blocks that moved. They are availability problems, and the drill saw them.

## Decision

- **Only active sales:** adoption and hand-back consider events whose `armed_until` is in the future.
- **In parallel:** block moves run 16 at a time. Adoption now takes seconds, well inside one 4 s renewal interval for a normal sale.
- **One shared, race-tolerant block move** (`moveBlock`): a cancelled transaction (someone else wrote epoch n+1) returns `false` instead of throwing. The hand-back reports `RETURNED_BLOCKS` and re-reads on its next pass.
- **Hand-back items carry the slot epoch** they were returned under. Adoption for a takeover at slot epoch E skips blocks whose head is a `HANDBACK` stamped with E or later, so a slow adoption can't undo a hand-back. A later takeover (epoch E + 2) adopts them as usual.

## Safety

All four changes only skip or reorder ownership moves. Each move is still a conditional write of a new epoch item, exactly as model-checked, so safety is unchanged.

## Tests

`test/escrow.int.test.ts`: a hand-back during a still-running adoption (adoption re-takes nothing; the later takeover does), and adoption ignoring ended sales.
