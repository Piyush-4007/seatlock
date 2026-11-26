# ADR-0004: Booking saga as a DynamoDB state machine; Step Functions for refunds

**Status:** Accepted · 26 Nov 2026

## Context

A booking is a saga: hold → payment intent → wait for webhook → confirm, or release and refund. It must give exactly-once _effects_ over at-least-once delivery (G3, G4), survive Lambda crashes, and stay cheap at millions of bookings (G8).

## Decision

- **Hot path (every booking):** the order is an item with an explicit `state`. Every step is a **conditional update from the expected current state** (`ConditionExpression: state = :from`). Duplicates, retries and reordered webhooks become no-ops. Timeouts are handled by the sweeper (EventBridge Scheduler) querying a GSI by expiry.
- **Cold path (refunds/compensation, a small fraction of orders):** **Step Functions Standard**: retries with backoff, a visible audit trail per refund, and the `.waitForTaskToken` pattern where a gateway callback is needed.

## Alternatives

| Option                                    | Why not                                                                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Step Functions Standard for every booking | Billed per state transition (on the order of $25 per million transitions at list price). A booking needs ~6+ transitions, which would dominate cost per 1M bookings |
| Step Functions Express                    | Cheap, but no `.waitForTaskToken` and at-least-once execution, so the saga still needs idempotent state                                                             |
| Lambda durable functions                  | Newer checkpointed option; worth a look, but less familiar to reviewers. Kept as the alternative to evaluate if the state machine grows                             |
| Distributed transaction across services   | Not available across DynamoDB + an external gateway; sagas with compensation are the standard answer                                                                |

## Consequences

- ✅ Cost per booking stays at a handful of DynamoDB writes plus Lambda time.
- ✅ The state machine is plain data, so the history checker and reconciler can read it directly.
- ⚠️ We own timeout handling (sweeper). Covered by G5 measurements and the missing-webhook fault test.
- **Revisit if:** the order flow grows many branches, where a visual workflow would pay for itself.
