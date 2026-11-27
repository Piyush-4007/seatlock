# ADR-0009: Waiting room with sharded positions, time-based admission, and an edge token check

**Status:** Accepted · 28 Nov 2026

## Context

A flash sale puts the whole crowd on the system in seconds. We want (G6) admission in roughly arrival order, a hard cap on how many buyers reach the booking path per second, no shared "admitted" item to become a hot key, and unadmitted traffic stopped before it costs a Lambda invocation.

## Decision

1. **Position = sharded counter.** `POST /queue/join` increments one of N counter items, **sharded by partition key** (`QUEUE#<event>#S<k>`) and computes `position = seq × N + k`. Positions are unique; with N > 1 they interleave across shards in roughly arrival order. N = 1 is the naive single counter, kept as the baseline the first load test is designed to break (one DynamoDB item tops out around 1,000 writes/s).
2. **Admission is a pure function of time.** `admittedUpTo = burst + rate × (now − saleOpen) − 1`, from the event config. There is no admit Lambda and no "admitted_up_to" item to write or to hammer with reads; a status check is a signature check plus arithmetic.
3. **Stateless signed tokens.** Queue tickets and admission tokens are dot-separated fields + HMAC-SHA256 (`services/shared/src/tokens.ts`). The buyer id lives _inside_ the token (server-generated at join), replacing the Sprint 1–2 `x-buyer-id` header. Admission tokens expire after 10 minutes (reads get a 1 h grace).
4. **One hold per admission.** The token carries a nonce derived from the ticket; the nonce record is written **in the same transaction** as the hold. A failed attempt (seat taken) doesn't burn the admission; a second successful hold, or cancel-and-re-hold, is refused (`ADMISSION_ALREADY_USED`).
5. **Edge check.** CloudFront fronts the API. A CloudFront Function (JS 2.0) on every `/api/*` request rejects booking calls (`/holds`, `/orders`) without a valid token, and strips the `/api` prefix. The HMAC key is read from a **CloudFront KeyValueStore**, synced from Secrets Manager by `scripts/sync-admission-key.sh`, so the secret is never in code or templates. Lambda re-verifies every token; the edge check is load shedding, not the only gate.
6. **Edge-cached event page.** `GET /api/events/{id}` is cached for 5 s at the edge, so a read storm on the event page costs about one origin call per edge location per 5 s.

**Lesson from load test B:** the first version put the shards in the _sort_ key (`QUEUE#<event>` / `SHARD#k`). All 32 items then lived in one partition and shared its write budget, so throttling did not improve. Sharding must spread the _partition_ key.

## Alternatives

| Option                                                                | Why not                                                                                                             |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Single counter item                                                   | Hot key (≈1,000 writes/s per item). Kept as baseline A in the load test                                             |
| Admit Lambda raising a shared "admitted_up_to" item every few seconds | EventBridge Scheduler's minimum is 1 minute; a shared item becomes a read hot key; the time formula needs no writer |
| Cognito user pools for buyer identity                                 | Adds a sign-up flow that doesn't serve G1–G9; the waiting room _is_ the identity boundary                           |
| Lambda@Edge for the token check                                       | Heavier and slower to start; HMAC verification fits CloudFront Functions                                            |
| Asymmetric (public-key) tokens verified at the edge                   | CloudFront Functions' crypto supports hashes and HMAC, not signature verification                                   |
| AWS WAF rate rules                                                    | Monthly + per-request cost; deferred to the final demo                                                              |

## Consequences

- ✅ Unadmitted booking traffic stops at the edge; queue polling scales without touching DynamoDB.
- ⚠️ The KVS key must be synced once after the first edge deploy (runbook step); until then the edge fails closed.
- ⚠️ The region-lock SCP had to exempt `cloudfront-keyvaluestore:*` (its data API is global).
- ⚠️ With N shards, fairness is "roughly" arrival order: measured as the Spearman correlation between join time and position in the load test.
