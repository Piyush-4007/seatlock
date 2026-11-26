# ADR-0008: Payments: a mock gateway with fault injection, settle-before-release, self-healing reconciler

**Status:** Accepted · 27 Nov 2026

## Context

G3 (no double charge) and G4 (every captured payment ends in a ticket or a refund) have to hold under the things real gateways actually do: at-least-once webhooks, duplicates, reordering, lost webhooks, declined cards, and responses lost _after_ the money moved. Real gateways can't be made to misbehave on demand, and real money is out of scope.

## Decision

1. **A mock gateway as a separate stack** (`Seatlock-MockGateway`: own table, secret, API, SQS delivery queue + DLQ) with Razorpay/Stripe-like semantics: intents created with an idempotency key, the buyer pays with the intent's client secret, captures happen at most once, refunds are idempotent, outcomes are reported by **HMAC-signed, timestamped webhooks**. Fault switches: delay, reorder window, duplicate copies (same or **new** event ids), drop rate, decline rate, pay-timeout-after-capture rate.
2. **Exactly-once effects come from conditional state transitions**, not from deduplication. Event-id dedupe only saves work; a duplicate with a new id is still a no-op because `PENDING_PAYMENT → CONFIRMED` can only happen once.
3. **Settle before release.** Before a hold's seats go back on sale (expiry or buyer cancel), the order is settled with the gateway: the intent is cancelled, and if the gateway answers "already captured", the capture is applied instead. A lost capture webhook is therefore caught at expiry, and an unpaid intent can't be paid after its seats are resold.
4. **Refunds run on Step Functions Standard** (request → wait → check → loop, 1 h timeout, alarm on failure). The execution name is a pure function of (order, intent), so starting it twice is a no-op.
5. **The nightly reconciler self-heals.** For every captured payment it requires a ticket or a refund. A stale capture with neither is re-driven through the capture logic: confirm if the hold is still held, otherwise refund. Only what it can't fix is reported as an orphan (alarm).

## Why (5)

The delivery-chaos property test found that with a hold released _without_ settlement (a bug, or the region failover of Sprint 4) **and** the capture webhook lost, no component would ever look at that payment again. Flagging it nightly isn't enough for G4, so the reconciler now fixes it. A deliberate mutant (refunds silently never start) is caught by the same test with a 2-step counterexample.

## Alternatives

| Option                               | Why not                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| Razorpay test mode only              | Can't inject duplicates/drops/timeouts on demand; kept as an optional final demo  |
| Dedupe on event id as the main guard | A gateway that resends with new ids would double-apply; transitions are the guard |
| Step Functions for every booking     | Cost (ADR-0004); used only for the low-volume refund path                         |
| Reconciler that only reports         | Leaves money stuck until a human acts; G4 is about outcomes                       |

## Consequences

- ✅ G3/G4 are tested with every fault on at once, locally (property test) and against the deployed system (fault run).
- ⚠️ Two Secrets Manager secrets (~$0.80/month total): gateway root (API key + webhook secret derived via HMAC) and the ticket-signing root.
- ⚠️ If the gateway is unreachable at expiry, the hold is kept and retried next sweep (G5 can stretch during a gateway outage; G4 wins).
