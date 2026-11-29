# Runbook: deploy Seatlock from scratch

From an empty AWS account to two selling regions answering `/health`. About 45 minutes, most of it waiting for CloudFormation and DNS. Commands are PowerShell from the repo root unless marked WSL.

## 0. Prerequisites (once)

| Need                                                                             | Why                                                                                                                |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| AWS account in an Organization, with the SCP in [security.md §1](../security.md) | Region allow-list, no access keys                                                                                  |
| A domain with a Route 53 hosted zone **in that account**                         | Latency routing + health checks for POST traffic; put its zone id in `infra/lib/config.ts` (`domain.hostedZoneId`) |
| Node 22+, pnpm 10, AWS CLI v2 (WSL is fine), Docker (DynamoDB Local for tests)   | Build, test, deploy                                                                                                |
| A fork/clone on GitHub                                                           | CI deploys with OIDC                                                                                               |

Edit `infra/lib/config.ts`: `account`, `domain.*`, `github.owner/ownerId/repo/repoId` (get the ids with `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`), `resultsBucket`.

## 1. Build and check locally

```powershell
pnpm install
pnpm lint; pnpm typecheck; pnpm test; pnpm synth
```

`pnpm synth` runs cdk-nag; it must finish with no errors.

## 2. Credentials, guardrail policies and CDK bootstrap

```powershell
wsl -d Ubuntu -- bash -lc '~/.local/bin/aws login'     # once per day
wsl -d Ubuntu -- bash -lc 'cd <repo> && bash infra/bootstrap/harden.sh'   # creates seatlock-boundary + seatlock-cfn-exec, EBS default encryption
. .\scripts\aws-env.ps1
cd infra
pnpm exec cdk bootstrap --cloudformation-execution-policies arn:aws:iam::<account>:policy/seatlock-cfn-exec `
  aws://<account>/ap-south-1 aws://<account>/ap-south-2 aws://<account>/ap-southeast-1 aws://<account>/us-east-1
```

Four regions: the two selling regions, the witness (Singapore) and us-east-1 (CloudFront certificate). The execution policy replaces CDK's default `AdministratorAccess`: CloudFormation may only create roles that carry the `seatlock-boundary` permissions boundary ([security.md §8.2](../security.md)). If a new stack needs a service the policy doesn't list, the deploy fails with `AccessDenied`; add the service to `infra/bootstrap/seatlock-cfn-exec.json` and re-run `harden.sh`.

## 3. The OIDC deploy role (by hand, once)

```powershell
pnpm exec cdk deploy Seatlock-Bootstrap
```

CI never deploys this stack, so it can't widen its own rights. Create a GitHub environment named `prod` (Settings → Environments).

## 4. Everything else

Either push to `main` (CI deploys), or from the laptop:

```powershell
pnpm exec cdk deploy Seatlock-Audit Seatlock-Witness Seatlock-Data Seatlock-MockGateway 'Seatlock-Regional-*' Seatlock-EdgeCert Seatlock-Edge --require-approval never
```

Order is handled by stack dependencies: witness and data first (the global table with replicas in both regions, secrets replicated to both), then the mock gateway, then each region's booking service, certificates and Route 53 records, then CloudFront.

## 5. One manual step: the edge admission key

The CloudFront KeyValueStore is created empty. Copy the waiting-room HMAC key into it (WSL):

```bash
bash scripts/sync-admission-key.sh
```

Re-run it only after rotating `seatlock/admission`.

## 6. Check

```powershell
curl https://api-mum.seatlock.link/health      # 200, version = deployed SHA, fence ACTIVE once a sale is armed
curl https://api-hyd.seatlock.link/health
curl https://api.seatlock.link/health          # nearest healthy region
```

Then a first event, owned half by each region and armed (lease loops run) for 2 hours, and the two-region smoke test against it:

```powershell
pnpm --filter @seatlock/booking create-event --event demo1 --mode SEATED --capacity 100 --split 0.5
pnpm --filter @seatlock/loadtest exec tsx smoke-multiregion.ts --event demo1
```

## Gotchas met on the way

- Certificates validate through DNS in the hosted zone; if the zone isn't in this account, ACM waits forever.
- A first on-demand table starts at 4,000 WCU/s warm throughput; set warm throughput before a big storm.
- New accounts have a low Lambda concurrency quota (sometimes 10). Ask for 1,000 in both selling regions before load tests.
- Log groups have fixed names; a failed first deploy can leave them behind and block the next one. Delete `/seatlock/<label>/*` log groups that no stack owns, then redeploy.

---

Built by Piyush Singh. Not affiliated with AWS.
