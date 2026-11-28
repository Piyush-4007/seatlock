# ADR-0012: Hand a slot back in two phases, gated on replication

**Status:** Accepted · 28 Nov 2026 · amended by ADR-0015 (race-safe, parallel) and ADR-0016 (also drain the holder's own sales)

## Context

After a takeover (ADR-0010) the survivor holds the lost region's slot and sells its blocks. When the lost region is healthy again, someone has to give the slot back. Until Sprint 5 that was a manual table edit, which is how the storms' mutual takeover was cleared.

## Decision

The **holder** runs the hand-back (`scripts/hand-back.ts`, `escrow/handback.ts`), idempotently, until it reports `DONE`:

1. **Return the blocks.** Every block whose epoch-1 owner is the home region and that the holder now owns gets an ownership item at epoch n+1 owned by the home region (`reason: HANDBACK`); epoch n is superseded. The holder stops selling those seats immediately, because its seat writes check ownership in its own table.
2. **Release the slot only when drained.** The holder reads the home region's replica and compares every ownership and seat item it has for those blocks. Only when all match does it compare-and-set the witness slot back to the home region (epoch + 1). The home region's lease loop then renews, and it sells again, copying seat state forward lazily as usual.

## What the model found

Hand-back was added to the protocol model as an action allowed at any time, even while the home region is still down (stricter than the runbook). The model rejected the first two designs:

| Variant                                            | Result                                                    |
| -------------------------------------------------- | --------------------------------------------------------- |
| One step: slot back + ownership items together     | ❌ double sale after 276 runs                             |
| Eager copy of seat state into epoch n+1            | ❌ double sale (the holder's own view can be stale)       |
| Gate on the ownership items only                   | ❌ double sale, rare: 1 in ~17–90k runs                   |
| **Gate on ownership + every seat item (as built)** | ✅ 0 in 40,000 runs, ~10,000 hand-backs, both skew bounds |

- **One step:** during a partition the holder took over and sold; the home region got its slot back before it had seen those sales, and sold the seats again.
- **Eager copy:** the holder can itself be missing a sale the home region confirmed just before it was cut off. Copying its view into the new epoch froze a stale `AVAILABLE`; lazy copy-forward reads the home region's own (complete) view instead.
- **Ownership only:** ownership items and seat items replicate independently; a seat write can still be in flight when the ownership item arrives.

The ablation for the rare case needs a 300,000-run budget, with a fixed seed so CI is deterministic.

## Consequences

- ✅ Returning a slot is one command, safe to re-run, and model-checked.
- ⚠️ The home region's blocks pause between phase 1 and phase 2 (typically ~1 s of replication). Buyers are forwarded and retry.
- ⚠️ Phase 2 reads every seat item of the returned blocks in both regions: ~2 × (blocks) queries per attempt. Fine for an operator action, not for a hot path.
- ⚠️ General-admission shards are still not adopted on takeover, so there is nothing to hand back for them (design §5.10 #3).
