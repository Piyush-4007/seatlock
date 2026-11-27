#!/usr/bin/env bash
# Copies the waiting-room HMAC key from Secrets Manager into the CloudFront
# KeyValueStore used by the edge admission check. Run once after the first
# Seatlock-Edge deploy (and after any key rotation). WSL: needs `aws login`.
#   bash scripts/sync-admission-key.sh
set -euo pipefail
export PATH="$HOME/.local/bin:$PATH"
P=(--profile "${AWS_PROFILE_NAME:-seatlock}")
KEY=$(aws secretsmanager get-secret-value "${P[@]}" --region ap-south-1 --secret-id seatlock/admission --query SecretString --output text)
ARN=$(aws cloudfront describe-key-value-store "${P[@]}" --name seatlock-admission --query KeyValueStore.ARN --output text)
ETAG=$(aws cloudfront-keyvaluestore describe-key-value-store "${P[@]}" --kvs-arn "$ARN" --query ETag --output text)
aws cloudfront-keyvaluestore put-key "${P[@]}" --kvs-arn "$ARN" --key admission-key --value "$KEY" --if-match "$ETAG" --query ItemCount --output text >/dev/null
echo "admission key synced to $ARN (value not printed)"
