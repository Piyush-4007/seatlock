# ADR-0001: Compute on AWS Lambda (ARM64)

**Status:** Accepted · 26 Nov 2026

## Context

Traffic is extremely spiky: near zero most of the time, then a flash sale that goes from 0 to peak in seconds. The project must idle at ≈ $0 (G8) and be redeployable to two regions from one codebase.

## Decision

All request handling and background jobs run on **AWS Lambda, Node.js 24 LTS, ARM64 (Graviton)**. Node.js 26 is available but only reached LTS in Oct 2026; the cdk-nag "latest runtime" rule is suppressed with that reason and revisited once 26 has been GA on Lambda in both regions for a while, behind API Gateway HTTP APIs and EventBridge Scheduler. Lambdas run **outside a VPC** (DynamoDB, SQS and Step Functions are reached over public AWS endpoints), so no NAT Gateway is needed.

## Alternatives

| Option           | Why not                                                                  |
| ---------------- | ------------------------------------------------------------------------ |
| ECS Fargate      | Pays for idle tasks; scaling from 0 to peak in seconds needs pre-warming |
| EC2 Auto Scaling | Same idle cost, slower scale-out, more to patch                          |
| Lambda in a VPC  | Needs NAT Gateways (~$32/month each per AZ) for no benefit here          |

## Consequences

- ✅ Idle cost ≈ $0; per-request billing makes "cost per 1M bookings" directly measurable.
- ✅ ARM64 is cheaper per GB-second than x86.
- ⚠️ **Account concurrency quota** is the real ceiling. New accounts start at 10; 1,000 was requested on 26 Nov 2026 in both regions. Load tests must not start before approval.
- ⚠️ Cold starts add latency at the start of a spike. Measured in S3; provisioned concurrency only if the numbers justify it.
- **Revisit if:** sustained (not spiky) traffic made always-on containers cheaper, or cold-start p99 breaks the latency budget.
