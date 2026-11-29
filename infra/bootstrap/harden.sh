#!/usr/bin/env bash
# Least-privilege deploys + account hygiene (docs/security.md §2, §8). Idempotent. WSL, needs
# an admin session for the account (`aws login`, profile seatlock). Run from the repo root:
#   bash infra/bootstrap/harden.sh
# then re-bootstrap CDK with the execution policy (PowerShell, repo root):
#   . .\scripts\aws-env.ps1; cd infra
#   pnpm exec cdk bootstrap --cloudformation-execution-policies arn:aws:iam::<account>:policy/seatlock-cfn-exec `
#     aws://<account>/ap-south-1 aws://<account>/ap-south-2 aws://<account>/ap-southeast-1 aws://<account>/us-east-1
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH" AWS_PAGER=""
P=(--profile "${AWS_PROFILE_NAME:-seatlock}")
here="$(cd "$(dirname "$0")" && pwd)"
ACCOUNT=$(aws sts get-caller-identity "${P[@]}" --query Account --output text)
REGIONS=(ap-south-1 ap-south-2 ap-southeast-1 ap-northeast-1 ap-northeast-2 ap-northeast-3 us-east-1)

doc() { sed "s/\${ACCOUNT}/$ACCOUNT/g" "$here/$1.json"; }

# 1. The two customer-managed policies (create, or add a new default version).
for name in seatlock-boundary seatlock-cfn-exec; do
  arn="arn:aws:iam::$ACCOUNT:policy/$name"
  if aws iam get-policy "${P[@]}" --policy-arn "$arn" >/dev/null 2>&1; then
    # keep at most 5 versions: drop the oldest non-default one first
    old=$(aws iam list-policy-versions "${P[@]}" --policy-arn "$arn" \
      --query 'Versions[?IsDefaultVersion==`false`]|sort_by(@,&CreateDate)[0].VersionId' --output text)
    n=$(aws iam list-policy-versions "${P[@]}" --policy-arn "$arn" --query 'length(Versions)' --output text)
    [ "$n" -ge 5 ] && aws iam delete-policy-version "${P[@]}" --policy-arn "$arn" --version-id "$old"
    aws iam create-policy-version "${P[@]}" --policy-arn "$arn" --set-as-default \
      --policy-document "$(doc $name)" --query PolicyVersion.VersionId --output text
  else
    aws iam create-policy "${P[@]}" --policy-name "$name" --policy-document "$(doc $name)" \
      --tags Key=project,Value=seatlock --query Policy.Arn --output text
  fi
done

# 2. Boundary on every existing app role first, so CloudFormation's next update (which may only
#    touch roles that already carry it) never meets a role without one.
for role in $(aws iam list-roles "${P[@]}" --query 'Roles[?starts_with(RoleName,`Seatlock`)].RoleName' --output text); do
  aws iam put-role-permissions-boundary "${P[@]}" --role-name "$role" \
    --permissions-boundary "arn:aws:iam::$ACCOUNT:policy/seatlock-boundary"
  echo "boundary -> $role"
done

# 3. EBS encryption by default in every region the SCP allows.
for r in "${REGIONS[@]}"; do
  aws ec2 enable-ebs-encryption-by-default "${P[@]}" --region "$r" --query EbsEncryptionByDefault --output text \
    | sed "s/^/ebs default encryption $r: /"
done
