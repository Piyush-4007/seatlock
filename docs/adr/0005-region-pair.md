# ADR-0005: Regions: Mumbai + Hyderabad (Singapore only for the MRSC baseline)

**Status:** Accepted · 26 Nov 2026

## Context

Buyers are in India. We want two independent regions close to them, both able to sell.

## Decision

- **Selling pair:** Mumbai `ap-south-1` (primary) + Hyderabad `ap-south-2`.
- **Baseline B3 only:** MRSC in Mumbai + Singapore `ap-southeast-1` + a witness/third region, deployed for benchmark runs and destroyed after.
- **Global services** (CloudFront, Route 53, IAM, Budgets) use `us-east-1` where AWS requires it.
- An SCP on the Seatlock account denies every other region (ADR-0007).

## Evidence (checked 26 Nov 2026)

- Hyderabad is an **opt-in region**: disabled by default in a new account, enabled with `aws account enable-region`.
- Hyderabad has every service in the design (Lambda, API Gateway, DynamoDB, SQS, EventBridge Scheduler, Step Functions, CloudWatch, X-Ray, EC2, SSM, S3, KMS). It lacks **AWS FIS** and **Aurora DSQL**.
- MRSC supports Mumbai but **not Hyderabad**.

## Alternatives

| Option                                 | Why not                                                                             |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| Mumbai + Singapore as the selling pair | Singapore is far from most Indian users; loses the "both regions in India" property |
| Mumbai only, multi-AZ                  | Survives an AZ loss, not a region loss (that's baseline B1)                         |

## Consequences

- ⚠️ No FIS in Hyderabad: drills that fail Hyderabad use the free method (reserved concurrency = 0 + forced health-check failure). FIS is used for Mumbai drills.
- ⚠️ Singapore must be added to the SCP before B3 is deployed.
