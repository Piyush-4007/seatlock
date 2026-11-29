# Runbook: teardown

Two levels. **Session teardown** after every test session (back to idle, ≈ $0/day). **Full teardown** removes Seatlock from the account.

## Session teardown (end of every AWS session)

1. Delete the test-only stacks that exist:

   ```powershell
   . .\scripts\aws-env.ps1
   cd infra
   pnpm exec cdk destroy Seatlock-LoadRunners Seatlock-Chaos Seatlock-B3 --force
   ```

2. Put the production limits back (session deploys raise the API throttle and SQS pollers, and may turn chaos on). Any push to `main` does it; by hand:

   ```powershell
   Remove-Item Env:SEATLOCK_API_RATE, Env:SEATLOCK_API_BURST, Env:SEATLOCK_SQS_CONCURRENCY, Env:SEATLOCK_CHAOS -ErrorAction SilentlyContinue
   pnpm exec cdk deploy Seatlock-MockGateway 'Seatlock-Regional-*' --require-approval never
   ```

3. Check, in **both** selling regions (WSL):

   ```bash
   for r in ap-south-1 ap-south-2; do
     aws --profile seatlock ec2 describe-instances --region $r --filters Name=instance-state-name,Values=pending,running --query 'Reservations[].Instances[].InstanceId'
     aws --profile seatlock resourcegroupstaggingapi get-resources --region $r --tag-filters Key=project,Values=seatlock --query 'ResourceTagMappingList[].ResourceARN' --output text | tr '\t' '\n' | cut -d: -f3 | sort | uniq -c
   done
   aws --profile seatlock fis list-experiments --region ap-south-1 --query 'experiments[?state.status==`running`]'
   ```

   Expected: no instances, no running experiments; only the long-lived set below.

4. `/health` in both regions: `200`, the CI version, no `chaos` flag.
5. If a region drill ran: `chaos/results/kill-*.json` must not exist (see [region-kill.md](region-kill.md)).
6. Glance at Cost Explorer for today (lags ~24 h).

**Long-lived set** (what idle costs): the global table + witness table (on demand: $0 with no traffic), Lambda/API/SQS/Step Functions (pay per use), secrets (3 × 2 regions), Route 53 zone + health checks, the CloudFront distribution, the results bucket. The lease and sweeper schedules fire every minute and exit at once when no sale is armed.

## Full teardown

Tables and secrets are `RETAIN` with deletion protection, on purpose. To remove everything:

```powershell
pnpm exec cdk destroy Seatlock-Edge Seatlock-EdgeCert 'Seatlock-Regional-*' Seatlock-MockGateway --force
```

Then by hand (WSL), after exporting anything you want to keep from the results bucket:

```bash
aws --profile seatlock dynamodb update-table --region ap-south-1 --table-name seatlock --no-deletion-protection-enabled
# remove the Hyderabad replica first, then delete the table
aws --profile seatlock dynamodb update-table --region ap-south-1 --table-name seatlock --replica-updates '[{"Delete":{"RegionName":"ap-south-2"}}]'
aws --profile seatlock dynamodb delete-table --region ap-south-1 --table-name seatlock
aws --profile seatlock dynamodb update-table --region ap-southeast-1 --table-name seatlock-witness --no-deletion-protection-enabled
aws --profile seatlock dynamodb delete-table --region ap-southeast-1 --table-name seatlock-witness
```

Then `cdk destroy Seatlock-Data Seatlock-Witness`, delete the secrets (`seatlock/*`, with their replicas), empty and delete the results bucket, and delete leftover `/seatlock/*` log groups. `Seatlock-Bootstrap` last, if CI should stop deploying.

The domain and hosted zone are separate: deleting the zone stops the domain resolving, and the registration (auto-renew off) simply expires.

---

Built by Piyush Singh. Not affiliated with AWS.
