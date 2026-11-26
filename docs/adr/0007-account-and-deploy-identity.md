# ADR-0007: Dedicated AWS member account; GitHub OIDC deploys, no access keys

**Status:** Accepted · 26 Nov 2026

## Context

Seatlock runs load tests and deliberately breaks things. Its cost must be measurable exactly (G8), its blast radius isolated from other projects, and no long-lived credentials may exist anywhere.

## Decision

- An **AWS Organization** with the existing account as management account, and a **dedicated Seatlock member account**. Humans and the dev CLI reach it by assuming `OrganizationAccountAccessRole` from a short-lived `aws login` session.
- An **SCP** (`seatlock-guardrails`) on the member account: deny everything outside the allowed regions (global services exempt), deny `iam:CreateAccessKey`, deny leaving the organization.
- A **budget** scoped to the linked account, with alerts at $25/$50/$75 and a $100 forecast alert.
- **CI deploys through GitHub OIDC.** Role `SeatlockGitHubDeploy` trusts only this repo's `main` branch and `prod` environment, using GitHub's **immutable subject** form (`repo:<owner>@<ownerId>/<repo>@<repoId>:...`), and may only assume the CDK bootstrap roles. It is deployed by hand; CI never modifies its own role.

## Alternatives

| Option                                               | Why not                                                                         |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| Same account as other projects, tag-based separation | Shared quotas and blast radius; Cleave's dogfood scan would see unrelated roles |
| IAM user with access keys in GitHub secrets          | Long-lived secret; the SCP now forbids creating keys at all                     |
| IAM Identity Center                                  | Better for teams; overhead for one developer today                              |

## Consequences

- ✅ Verified 26 Nov 2026: SCP blocks other regions and access-key creation; CI deployed commit `11656b5` to both regions with no stored credentials.
- ⚠️ New member accounts start with low quotas (Lambda concurrency = 10). Increases requested.
- **Before the repo goes public:** add a required reviewer to the `prod` environment.
