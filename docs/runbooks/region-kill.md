# Runbook: a region goes down (and comes back)

Applies to the two selling regions, Mumbai (`ap-south-1`) and Hyderabad (`ap-south-2`).
Rehearsed with `chaos/drill.ps1`; results in `docs/results.md` (Sprint 5).

## What happens on its own

| Time after the outage (drill 3, measured) | What                                                                                                                                       | Who does it                       |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| 0                                         | The region's API stops answering                                                                                                           | —                                 |
| ~8 s                                      | Its lease loop's self-probe of `/health` fails twice in a row, so it stops renewing (ADR-0014)                                             | the dead region's lease loop      |
| 20 s                                      | Its fence lapses (last renewal + 15 s − 2 s); even a half-alive instance can't write a seat now                                            | the dead region's own fence check |
| 31 s                                      | The peer has seen the lease unchanged for L + margin while watching continuously, and takes the slot (compare-and-set on `rvn`, epoch + 1) | peer `seatlock-<label>-lease`     |
| 34 s                                      | The peer sells the dead region's seats (blocks copied forward to its epoch)                                                                | peer API                          |
| ~2 min                                    | Route 53 marks the region unhealthy; `api.seatlock.link` answers with the peer only                                                        | Route 53                          |

Clients pinned to a regional name (`api-mum`, `api-hyd`) get errors; the app should fall
back to the other regional name, or use `api.seatlock.link`, which drops the dead region.

## What an operator does

1. **Nothing, during the outage.** Selling continues in the surviving region. Don't touch
   the witness table by hand.
2. **When the region is healthy again** it comes back _fenced_: its `/health` answers 503
   (`TAKEN_OVER`) and it stays out of DNS, because the peer still holds its slot.
3. **Hand the slot back** from a machine with Seatlock credentials (repo root):

   ```powershell
   . .\scripts\aws-env.ps1
   pnpm --filter @seatlock/booking hand-back --home ap-south-1 --holder ap-south-2
   ```

   It returns the blocks (epoch + 1, reason `HANDBACK`), waits until the home replica has
   every ownership and seat item for them, then gives the slot back. Safe to re-run. Exit
   0 = done (or already home), 1 = someone else holds the slot, 2 = timed out waiting for
   replication (re-run it; the blocks are already returned, so nobody sells them meanwhile).
   After replication into the home region has stalled (FIS drill, game day), the backlog
   took about 5 minutes to drain, longer than the default `--timeout 300`. Exit 2 there is
   expected: wait, then re-run.

4. Check `https://api-mum.seatlock.link/health` answers 200 with `fence.status: ACTIVE`.
   Route 53 puts it back in `api.seatlock.link` within ~1–2 minutes.

## Rehearsing it

```powershell
. .\scripts\aws-env.ps1
pnpm --filter @seatlock/chaos kill-region --region ap-south-1            # kill
pnpm --filter @seatlock/chaos kill-region --region ap-south-1 --restore  # undo
.\chaos\drill.ps1 -Event <3,000-seat split event> -Name drill1           # full drill under load
```

`kill-region` sets reserved concurrency 0 on every `seatlock-<label>-*` function and adds a
Deny (DynamoDB, SQS, Step Functions) to their roles. The Deny is slow to reach invocations
that are already running (drill 2: not within 45 s); the lease loop's self-probe is what
stops renewals. Its
saved state is in `chaos/results/kill-<label>.json`; if a kill is ever interrupted, run the
restore, which reads that file.

**After any drill:** confirm no function still has reserved concurrency 0 and no role still
has the `seatlock-chaos-region-kill` policy (`kill-region --restore` refuses to run twice,
and `chaos/results/kill-<label>.json` must not exist).
