# ADR-0013: Count a peer's silence only while continuously watching

**Status:** Accepted · 29 Nov 2026

## Context

A region takes over its peer's slot when the peer's lease (`rvn` at the witness) has not moved for L + margin (20 s) **on the watcher's own clock** (ADR-0010). The watcher persists its observation (`WATCH#<slot>`: the `rvn` it saw and when it first saw it) so the observation survives across lease-loop invocations.

The first live region-kill drill (Sprint 5, `chaos/drill.ps1`) found that this observation also survives across **sales**. Lease loops idle between sales; the last observation was hours old. When the next sale was armed, Hyderabad's first check saw Mumbai's lease "unchanged for 9 hours" and took over a perfectly healthy Mumbai before Mumbai's loop had even started. Mumbai fenced itself as designed, so nothing was double sold (the drill's checker passed). But Mumbai sold nothing for that sale until the slot was handed back, and the drill measured a takeover that had already happened.

A second, smaller race has the same root: the loops are started by a once-a-minute schedule in each region, so at the start of a sale one region's loop can be up to a minute ahead of the other's. Twenty seconds of silence then means "not started yet", not "dead".

## Decision

Two extra rules in `watchPeer` (`services/booking/src/escrow/lease.ts`):

1. **Continuous watching.** Each check records `last_checked`. If my own previous check is more than `WATCH_GAP_MS` (30 s) old, the observation is discarded and a fresh episode starts. 30 s is above the gap between two of my own lease-loop invocations (~5–10 s).
2. **Start grace.** A fresh episode sets `first_seen = now + PEER_START_GRACE_MS` (65 s: one schedule period plus slack), so the peer's silence only starts counting once its loop has certainly had a chance to run.

Cost: a region that is already dead when a sale is armed is taken over after ~85 s instead of 20 s. Sales are armed well before they open (`--armed-minutes`), so this costs nothing in practice. A region that dies **during** a sale is still taken over after 20 s, because the survivor has been watching all along.

## Why this needs no new model run

Both rules only ever make `first_seen` later than the old rule would. Every takeover the new rule performs, the old rule would also have performed at that moment, so every execution of the new protocol is an execution of the model-checked one (ADR-0010, ADR-0012). It's a refinement: safety (no double sale) carries over, and only availability changes.

## Tests

`test/escrow.int.test.ts`: the drill scenario (a stale observation hours old, the peer's loop a minute late: no takeover; it fails on the old code), the takeover time for a peer that never starts (grace + L + margin, within one renewal interval), and a gap in my own watching that restarts the clock.
