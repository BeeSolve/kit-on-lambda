#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INFRA_DIR="$SCRIPT_DIR/../examples/infra"

stacks=$(aws cloudformation list-stacks \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE UPDATE_ROLLBACK_COMPLETE DELETE_FAILED \
  --query 'StackSummaries[].StackName' \
  --output text)

for stack in $stacks; do
  case "$stack" in
    KitOnLambdaInteg-*)
      echo "Destroying $stack"
      # examples/infra/bin/app.ts derives stack names from INTEG_TIMESTAMP, the last name segment.
      (cd "$INFRA_DIR" && INTEG_TIMESTAMP="${stack##*-}" bunx cdk destroy "$stack" --force)
      ;;
  esac
done

# Asset buckets are retained and Lambda log groups are not part of the stacks, so destroy leaves
# them behind. Sweep them only when no integration stack is left, so a live deploy keeps its own.
remaining=$(aws cloudformation list-stacks \
  --query 'StackSummaries[?starts_with(StackName,`KitOnLambdaInteg-`) && StackStatus!=`DELETE_COMPLETE`].StackName' \
  --output text)

if [ -n "$remaining" ]; then
  echo "Skipping sweep, integration stacks still exist: $remaining"
  exit 0
fi

buckets=$(aws s3api list-buckets \
  --query 'Buckets[?starts_with(Name,`kitonlambdainteg-`)].Name' \
  --output text)

for bucket in $buckets; do
  echo "Deleting bucket $bucket"
  aws s3 rb "s3://$bucket" --force || echo "Could not delete bucket $bucket"
done

log_groups=$(aws logs describe-log-groups \
  --log-group-name-prefix /aws/lambda/KitOnLambdaInteg- \
  --query 'logGroups[].logGroupName' \
  --output text)

for log_group in $log_groups; do
  echo "Deleting log group $log_group"
  aws logs delete-log-group --log-group-name "$log_group" || echo "Could not delete log group $log_group"
done
