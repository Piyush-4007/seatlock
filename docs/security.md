# Security

What protects the account, the deploy path, the money path and the booking path, and how each piece was checked. Everything here is in the repo; nothing relies on a console setting that isn't written down.

## 1. Account and guardrails

| Control                                                                | What it does                                                                                                                                                                                                                                                                                                                                          | Where                                                 |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| **Separate member account** (`228873781549`) under an AWS Organization | Blast radius: Seatlock can't touch anything else Piyush runs                                                                                                                                                                                                                                                                                          | ADR-0007                                              |
| **SCP `seatlock-guardrails`**                                          | Denies every regional API outside Mumbai, Hyderabad, Singapore (witness), Tokyo/Seoul/Osaka (reserved for the B3 baseline) and us-east-1 (CloudFront cert); denies `iam:CreateAccessKey` (no long-lived keys can ever exist); denies leaving the organization. Verified: creating an access key and an SQS queue in a blocked region were both denied | `aws/scp-seatlock-guardrails.json` (outside the repo) |
| **IAM Access Analyzer** (external access)                              | Flags any resource shared outside the account                                                                                                                                                                                                                                                                                                         | `seatlock-external` in ap-south-1 and ap-south-2      |
| **Root user**                                                          | MFA on, never used day to day                                                                                                                                                                                                                                                                                                                         | —                                                     |
| **Budget**                                                             | `seatlock-100` with alerts at 50 / 75 / 100 %                                                                                                                                                                                                                                                                                                         | Billing                                               |
| **Human access**                                                       | Short-lived sessions only: `aws login` in the management account, then the `OrganizationAccountAccessRole` into Seatlock (`--profile seatlock`, `scripts/aws-env.ps1`). No IAM users, no keys on disk                                                                                                                                                 | —                                                     |

## 2. Deploy path: GitHub OIDC, no keys

```
git push main ──► GitHub Actions (lint · typecheck · test · synth · cdk-nag)
                     │  OIDC token (aud = sts.amazonaws.com)
                     ▼
              SeatlockGitHubDeploy  ── may only sts:AssumeRole cdk-hnb659fds-*
                     ▼
              CDK bootstrap roles  ── CloudFormation does the deploy, as
                     ▼
              cdk-…-cfn-exec-role  ── seatlock-cfn-exec policy (not AdministratorAccess):
                                      may only create roles that carry seatlock-boundary
```

- The trust policy pins GitHub's **immutable OIDC subject** (`repo:Piyush-4007@146482787/seatlock@1472470124:…`). A deleted and re-created repo with the same name, or a fork, gets a different subject and can't deploy.
- Only `refs/heads/main` and the protected `prod` environment match. Pull requests run checks only, with `permissions: contents: read` and no `id-token`.
- The deploy role holds **one permission**: assume the CDK bootstrap roles of this account. It can't read data, create users or change its own trust.
- `Seatlock-Bootstrap` (the role itself) is deployed by hand only; CI never deploys the stack that defines its own permissions.
- **A deploy can't mint an admin role.** CloudFormation runs as a scoped execution role, and every role the app creates carries a permissions boundary with no IAM rights (§8.2). This closed the admin path the Cleave scan found in CDK's default bootstrap.

## 3. IAM role inventory (runtime)

One role per function, written by hand with exact actions and ARNs. Each Lambda also gets `AWSLambdaBasicExecutionRole` (its own log group only) and X-Ray write.

| Function (per region)  | DynamoDB on own replica                         | Peer replica                          | Witness (Singapore)                                 | Other                                                        |
| ---------------------- | ----------------------------------------------- | ------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------ |
| `api`                  | Get, Put, Update, ConditionCheck, Query, Delete | Get, Query (replicate-before-confirm) | Get                                                 | read 3 secrets; send to webhook queue; start refund workflow |
| `webhook-worker`       | Get, Put, Update, ConditionCheck, Query         | Get, Query                            | Get                                                 | read 2 secrets; start refund workflow; consume webhook queue |
| `sweeper`              | same + Query on `index/gsi1`                    | Get, Query                            | Get                                                 | read 2 secrets; start refund workflow                        |
| `lease`                | Get, Put, Update, ConditionCheck, Query         | —                                     | **Get, Put, Update** (the only writer of its lease) | —                                                            |
| `reconciler`           | Get, Put                                        | —                                     | —                                                   | read 2 secrets                                               |
| `refund-task`          | Get, Update                                     | —                                     | —                                                   | read 2 secrets                                               |
| Refund state machine   | —                                               | —                                     | —                                                   | invoke `refund-task` only; logs + X-Ray                      |
| Mock gateway functions | own `seatlock-mockgw` table                     | —                                     | —                                                   | own secret; own SQS queue                                    |

Nothing has `dynamodb:*`, `Scan`, `DeleteTable` or `iam:*`. Test-only stacks (k6 runners, FIS, B3) have their own roles and are deleted after each session.

## 4. cdk-nag (AwsSolutions pack)

`cdk-nag` runs on every `cdk synth`, locally and in CI; **any unsuppressed finding fails the build**. Every suppression is in code with a written reason. Current suppressions:

| Rule                      | Count | Why it's accepted                                                                                                                                                                              |
| ------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IAM5 (wildcard)           | 7     | `<fn>:*` (function versions) generated by CDK; CDK bootstrap role names `cdk-hnb659fds-*`; Step Functions log delivery and X-Ray need `Resource: *` (AWS-documented); secret ARN random suffix |
| IAM4 (managed policy)     | 2     | `AWSLambdaBasicExecutionRole` only writes the function's own logs                                                                                                                              |
| SMG4 (no secret rotation) | 3     | Ticket-signing root must stay stable so issued tickets verify; admission-key rotation logs every queued buyer out; the mock gateway's root is test-only. Rotation is a documented manual step  |
| APIG4 (no API authorizer) | 1     | Public buyer API: throttled per stage, admission tokens checked at the edge **and** in the handler, webhooks HMAC-verified                                                                     |
| CFR1 / CFR2 / CFR3        | 3     | No geo block (travelling buyers); WAF deferred for cost (see §7); CloudFront access logs replaced by API access logs                                                                           |
| S1                        | 1     | Results bucket server-access logs add cost and nothing to the experiment (bucket is private, SSE-S3, 90-day expiry)                                                                            |
| L1                        | 1     | CDK's own custom-resource Lambda runtime                                                                                                                                                       |
| EC26 / EC28 / EC29 / VPC7 | 4     | Test-only k6 runners: ephemeral, no data, deleted after each session                                                                                                                           |

## 5. Booking path

**Waiting-room tokens** (`services/shared/src/tokens.ts`). Queue tickets and admission tokens are dot-separated fields + HMAC-SHA256, checked with `timingSafeEqual`. Admission tokens expire, carry the event and buyer, and allow one hold per admission.

**Checked twice.** A CloudFront Function (`infra/edge/admission.js`) verifies the token on every `/api/holds*` and `/api/orders*` request, using a key from a CloudFront KeyValueStore (never in code). Bad or expired tokens get `401` at the edge, so an unadmitted crowd never reaches API Gateway or Lambda. The Lambda verifies the token again; the edge check is load shedding, not the only lock.

**Throttles.** Each region's HTTP API stage is throttled (default 50 rps / burst 100). Load-test sessions raise it and CI resets it on the next push.

**Idempotency.** Every `POST` takes an `Idempotency-Key`; a replay returns the stored response. Five retries made 1 hold (results, Sprint 1).

## 6. Money path

- **Webhooks** are signed Stripe/Razorpay-style: `HMAC-SHA256(secret, "<timestamp>.<raw body>")`, rejected outside a 300 s window, compared in constant time (`services/shared/src/webhook.ts`).
- **Dedupe is by state, not by event id.** The chaos run sent extra copies with **new** event ids; the order state machine (conditional updates on the current state) still kept ≤ 1 capture per order: 902 captures for 902 tickets, 0 double charges, 0 orphans.
- **Secrets** (gateway root, ticket root, admission key) are in Secrets Manager, replicated to both selling regions so a region loss can't strand them. Sub-keys are derived with HMAC as a KDF, so one leaked sub-key doesn't reveal the others.
- **Tickets** are signed with a key only the booking service can read.
- **Money alarms:** reconciler orphans, double charges, sweep errors, unmatched webhooks and failed refund workflows each have a CloudWatch alarm at `> 0`.

## 7. Data

- DynamoDB: encrypted at rest (AWS-owned key), point-in-time recovery on, **deletion protection on**, `RETAIN` on stack delete. The witness table has the same settings.
- Results bucket: private, block public access, SSE-S3, TLS-only, 90-day expiry.
- No personal data: buyers are random ids; payments are mock.

## 8. Attack-path scan (Cleave)

[Cleave](https://github.com/Piyush-4007/Cleave) builds an IAM attack graph of an AWS account and reports privilege-escalation paths to admin, with the minimum set of edges that breaks them all. It ran against this account on 29 Nov 2026 through a read-only `CleaveAudit` role (`SecurityAudit` + `ViewOnlyAccess`, deleted after the scan): 176 resources, 58 IAM roles, 220 graph nodes, 13 s.

### 8.1 First scan: the deploy path was an admin door

**No runtime role could reach admin.** Every Lambda, Step Functions and Scheduler role in both regions had **0 paths**. Cleave did find 6 paths (9 routes), through two admin doors:

| Path | Route                                                                                                       | Verdict                                                                                                                                     |
| ---- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | Management account → `OrganizationAccountAccessRole` → `AdministratorAccess`                                | By design: the organization owner administers member accounts. Protected by the management account's own MFA                                |
| 2–5  | `cdk-hnb659fds-deploy-role` (each of 4 regions) → PassRole to `cdk-…-cfn-exec-role` → `AdministratorAccess` | **CDK's default bootstrap**: the CloudFormation execution role is admin, so anything that can deploy a stack is admin-equivalent. `Certain` |
| 6    | `SeatlockGitHubDeploy` → CDK deploy role → cfn-exec role → admin                                            | The same door, one hop earlier (`Possible`, 4 variants)                                                                                     |

Minimum cut (Cleave): the `AdministratorAccess` grant on the CDK execution role, which breaks all 9 routes.

### 8.2 The fix

- **Scoped execution role.** CDK is re-bootstrapped with `--cloudformation-execution-policies seatlock-cfn-exec` ([policy](../infra/bootstrap/seatlock-cfn-exec.json)) in place of `AdministratorAccess`. It may manage the AWS services the stacks use, but in IAM it may only create or change roles named `Seatlock*` **that carry the permissions boundary**, attach only the two AWS managed policies the app uses, and never edit a policy version, remove a boundary, or create users or keys.
- **Permissions boundary on every role** ([`seatlock-boundary`](../infra/bootstrap/seatlock-boundary.json)): a ceiling of data-plane actions (DynamoDB, SQS, logs, X-Ray, SSM, the app's S3 and secrets) with **no IAM at all**. Even a role created with an admin policy can't exceed it. `infra/lib/app.ts` stamps it on all 29 roles, including CDK's own custom-resource roles; a unit test fails the build if any role lacks it.
- Applied with [`infra/bootstrap/harden.sh`](../infra/bootstrap/harden.sh) (boundary on the live roles first, then re-bootstrap), then every production stack and a test stack were deployed and destroyed through the scoped role.

### 8.3 Re-scan after the fix

|                                                  | Before         | After |
| ------------------------------------------------ | -------------- | ----- |
| `Certain` paths to admin from inside the account | **5**          | **0** |
| `Possible` paths                                 | 1 (4 variants) | 9     |
| Management-account path (by design)              | 1              | 1     |
| Runtime roles with a path                        | 0              | 0     |

The 9 `Possible` paths all end on `iam:PutRolePolicy` in `seatlock-cfn-exec`. That call is allowed only on `Seatlock*` roles that already carry the boundary, so a policy written there is capped at the boundary, which grants no IAM. Cleave marks the condition `Possible` because it doesn't yet model a boundary on the _target_ role. That gap is on Cleave's backlog, not an open door here.

The same scan confirmed the hygiene fixes: a multi-region CloudTrail trail (`Seatlock-Audit` stack) and EBS encryption by default in every allowed region. Remaining findings: no password policy (there are no IAM users), root used for the one-time account setup, the buyer and mock-gateway APIs without an API Gateway authorizer (by design: tokens and HMAC are checked in code, §5), default VPC security groups and NACLs (low, unused).

**Dogfooding found 4 gaps in Cleave itself**, now on its backlog: regional resources in opt-in regions like Hyderabad were skipped silently; bucket settings it couldn't read in an opt-in region were reported as missing (the Hyderabad CDK bucket does have Block Public Access and KMS encryption); `*_SECRET_ID` variables, which hold a Secrets Manager _name_, were flagged as secrets; and boundary-conditioned IAM writes are rated `Possible` admin. IAM is global, so the attack-path results cover both regions.

## 9. Known gaps (deliberate, and what would close them)

| Gap                            | Why now                                          | At production scale                                                               |
| ------------------------------ | ------------------------------------------------ | --------------------------------------------------------------------------------- |
| No AWS WAF                     | ~$5/month + per request for a demo               | WAF on CloudFront with rate-based rules and the AWS bot-control group             |
| No secret rotation             | Stable keys keep tickets and queued buyers valid | Dual-key rotation (accept old + new during a window)                              |
| AWS-owned KMS keys             | No cost, no key-policy work                      | Customer-managed keys per data class, key policies scoped to roles                |
| One account for prod and tests | Budget                                           | Separate dev / test / prod accounts in the organization, CI promotes between them |
| Mock payment gateway           | No real money in a portfolio project             | Real PSP with the same webhook contract                                           |

---

Built by Piyush Singh. Not affiliated with AWS.
