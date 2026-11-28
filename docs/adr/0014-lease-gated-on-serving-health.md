# ADR-0014: Renew the lease only while the region can serve

**Status:** Accepted · 29 Nov 2026

## Context

A region keeps its slot by renewing a lease at the witness every 4 s (ADR-0010). The renewer is the lease loop, a separate Lambda function from the API. So the lease proves "this region's lease loop is alive", not "this region can sell".

Region-kill drill 2 (Sprint 5) showed the gap. The kill set reserved concurrency 0 on every Mumbai function, which stopped the API at once, and added an IAM Deny to their roles. The Mumbai lease invocation that was already running kept renewing for another **45 s with 0 failures**: the Deny never reached it. Mumbai's API was dead from t = 0, but Hyderabad could only take over at **66 s**, and sold its first Mumbai seat at **70 s**.

The drill's version ends when the loop's invocation ends. A real gray failure doesn't: a bad deploy of the API function, a broken API Gateway stage or a DynamoDB problem on the request path all leave the lease loop healthy. Mumbai would hold its slot, and its half of the seats, indefinitely while selling nothing.

## Decision

Before each renewal the lease loop probes its own region's public endpoint, `https://api-<label>.seatlock.link/health`. That path goes through Route 53, ACM, API Gateway, the API Lambda and a DynamoDB read.

- A probe passes if our handler answered for our region (200, or 503 while fenced), or if the stage throttled it (429: alive but busy, and a takeover wouldn't help because the peer has the same limits).
- After **2 failed probes in a row** the loop stops renewing, and it stops watching the peer, because a sick region shouldn't take over anyone. The fence lapses and the healthy peer takes over through the normal path.
- One flaky probe is tolerated: the fence stays valid for 13 s after the last renewal, and probes run every 4 s.
- The first passing probe resumes renewals immediately. If the peer took the slot meanwhile, the renewal reports `TAKEN_OVER` and the operator hands it back (ADR-0012).

Expected detection for a dead API: about 8 s (2 probes), plus the time the fence takes to lapse, plus L + margin at the peer. That's roughly 25–35 s, independent of how long a lease invocation lives.

## Safety

Not renewing is always safe: it's what a crashed region does, and the model checks crashes at any moment. The gate only adds availability.

## Trade-off

A false positive (two failed probes while the region is fine) causes an unnecessary takeover, which is an availability blip with a hand-back to undo it, never a double sale. The alternative, not noticing a dead API, strands half the inventory for the whole sale.
