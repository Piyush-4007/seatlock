# Runbook: a load-test session

How the storms, the B1–B4 benchmark and the drills in [results.md](../results.md) were run. A session costs a few dollars; check the budget (and remaining credits) first.

## 1. Raise the session limits

The public APIs are throttled at 50 rps by default (cost guard). For the session, redeploy the regional stacks **and the mock gateway** with higher limits:

```powershell
. .\scripts\aws-env.ps1
$env:SEATLOCK_API_RATE = '5000'; $env:SEATLOCK_API_BURST = '5000'; $env:SEATLOCK_SQS_CONCURRENCY = '10'
cd infra
pnpm exec cdk deploy Seatlock-MockGateway 'Seatlock-Regional-*' --require-approval never
```

Add `$env:SEATLOCK_CHAOS = '1'` only for skew / replication-lag drills (fault hooks in `services/booking/src/chaos.ts`).

## 2. Load generators

```powershell
pnpm exec cdk deploy Seatlock-LoadRunners -c runners=3 --require-approval never
```

Three k6 runners in Mumbai, driven over SSM (no SSH, no public ports). Options met in practice:

| Problem                                        | Flag                                          |
| ---------------------------------------------- | --------------------------------------------- |
| No c7g capacity in an AZ                       | `-c runnerType=c6g.xlarge` or `-c azOffset=1` |
| Spot instance reclaimed mid-run                | `-c spot=false` (on-demand)                   |
| Runners stop themselves after 2 h (cost guard) | redeploy the stack                            |

## 3. Run

```powershell
cd ..
pnpm --filter @seatlock/booking create-event --event s1 --mode SEATED --capacity 1000 --block-size 50 --split 0.5 --queue-shards 16 --admit-rate 2000
cd loadtest
pnpm exec tsx run.ts --label s1 --event s1 --mode SEATED --bases https://api-mum.seatlock.link,https://api-hyd.seatlock.link --blocks 20 --block-size 50 --buyer-rate 250 --ramp 10s --hold-for 20s
```

`run.ts` pushes the k6 script to every runner, starts them together, collects every request into `loadtest/results/<runId>/` and S3, then runs the history checker (`check.ts`): G1 (confirmed ≤ capacity), G2 (no seat confirmed twice), and that every seat a client was told is SOLD is SOLD in the table.

Packaged experiments:

```powershell
.\loadtest\storms.ps1 -Tag <tag>                         # Sprint 4 storms (B2 vs B4, G9 skew)
.\loadtest\bench.ps1 -Tag <tag> -B3Mum <url> -B3Sin <url> # B1–B4, 3 runs each (needs Seatlock-B3 deployed)
pnpm exec tsx bench-report.ts > results/bench.md          # the benchmark table
pnpm exec tsx cost.ts --dir results/<runId> --design B4   # cost per 1M bookings for one run
.\chaos\drill.ps1 -Event <event> -Name <name>             # region kill under load (see region-kill.md)
```

Leave ≥ 3 minutes between runs so each run's cost window is its own (`bench.ps1` does).

## 4. End of session

[teardown.md](teardown.md), session section: destroy runners / chaos / B3, put the default limits back, check both regions.

---

Built by Piyush Singh. Not affiliated with AWS.
