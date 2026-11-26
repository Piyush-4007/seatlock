# ADR-0003: Infrastructure as code with AWS CDK (TypeScript)

**Status:** Accepted · 26 Nov 2026

## Context

The same stack must deploy to two (later more) regions, the IAM must be least-privilege and reviewable, and the Lambda code and infrastructure should share types (table keys, environment names).

## Decision

**AWS CDK v2 in TypeScript**, one app in `infra/`:

- `Seatlock-Bootstrap`: GitHub OIDC provider + deploy role. Deployed by hand only.
- `Seatlock-Regional-<mum|hyd>`: one stack per selling region, deployed by CI.
- Later: global stack (CloudFront, Route 53), mock gateway, test-only stacks (load runners, chaos, baselines).

**cdk-nag (AwsSolutions)** runs in tests; any unsuppressed finding fails CI. Suppressions must carry a written reason.

## Alternatives

| Option             | Why not                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------- |
| Terraform          | Used in Cleave already; CDK adds a second IaC tool and keeps one language end to end           |
| AWS SAM            | Good for Lambda-only apps; weaker for multi-region, CloudFront, Route 53 and custom constructs |
| Raw CloudFormation | Verbose, no `grant*` helpers for least privilege                                               |

## Consequences

- ✅ `table.grantReadWriteData(fn)`-style grants keep each Lambda role minimal.
- ✅ Typed config (`infra/lib/config.ts`) is the single source of regions, account and repo identity.
- ⚠️ CloudFormation per-region stacks: cross-region references need explicit SSM parameters or stack outputs, not CDK cross-stack refs.
