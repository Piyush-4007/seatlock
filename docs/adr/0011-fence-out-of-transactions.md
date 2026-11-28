# ADR-0011: Check the fence before each seat write, not inside the transaction

**Status:** Accepted · 28 Nov 2026 · supersedes the "check it in every seat-writing transaction" part of ADR-0010

## Context

ADR-0010 put a `ConditionCheck` on `FENCE#<region>` (`valid_until > now`) into every seat-writing `TransactWriteItems`. The first Sprint 4 storm (6,222 buyers, 1,000 seats, two regions) showed the cost:

- DynamoDB transactions that touch the same item conflict, **even if both only read it**. One fence item per region was in every transaction, so seat transactions serialised on it and failed (`500` in the API).
- The lease Lambda's plain `PutItem` on the fence also conflicts with any ongoing transaction on it: `TransactionConflictException`. That error escaped the lease loop, ending the invocation; renewals stopped for up to a minute; each region took over the other's slot; both fenced. Safety held (0 double sales), selling stopped.

## Decision

1. **Before** each seat write (hold, GA hold, release, confirm) the region reads its own fence and proceeds only if `valid_until - now ≥ 1.5 s` (`FENCE_BUDGET_MS`) on its own clock. A positive read is reused for ≤ 1 s per Lambda container; eventually consistent reads are fine because a stale read can only show an older, smaller `valid_until`.
2. The lease loop catches every error, counts a failure and retries in 0.5 s instead of 4 s.

## Why this is still safe

The protocol model (ADR-0010) already models fencing as "a region stops writing once its own clock passes `valid_until`", not as a database check. The in-transaction check gave no extra protection anyway: `:now` was the client's clock at request build time, exactly like the new check. Revoking a fence (`TAKEN_OVER`) was never a safety mechanism: the peer only takes over 20 s after the last renewal it saw, while the fenced region stops at 13 s minus the 1.5 s budget.

## Consequences

- ✅ Re-run: 5/5 escrow runs, 0 double sales (final build: exactly 1,000 in every run; docs/results.md, Sprint 4).
- ✅ No hot item in seat transactions; transactions are 1 item smaller.
- ⚠️ A write must finish within 1.5 s of its check. SDK retries can stretch this; the 7 s gap between self-fence (13 s) and takeover (20 s) covers it.
- ⚠️ One extra read per write path, at most once a second per container.
