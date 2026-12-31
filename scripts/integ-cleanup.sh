#!/usr/bin/env bash
set -euo pipefail

# Optional first argument: only destroy the stacks of this INTEG_TIMESTAMP (the last name segment).
timestamp="${1:-}"

stacks=$(aws cloudformation list-stacks \
  --stack-status-filter CREATE_COMPLETE UPDATE_COMPLETE ROLLBACK_COMPLETE UPDATE_ROLLBACK_COMPLETE DELETE_FAILED \
  --query 'StackSummaries[].StackName' \
  --output text)

# Deleting a CloudFront distribution takes minutes, so delete every stack at once and wait for all.
# The stacks keep the CloudFormation execution role they were deployed with.
doomed=()
for stack in $stacks; do
  case "$stack" in
    KitOnLambdaInteg-*)
      if [ -z "$timestamp" ] || [ "${stack##*-}" = "$timestamp" ]; then
        echo "Destroying $stack"
        aws cloudformation delete-stack --stack-name "$stack"
        doomed+=("$stack")
      fi
      ;;
  esac
done

pids=()
for stack in ${doomed[@]+"${doomed[@]}"}; do
  aws cloudformation wait stack-delete-complete --stack-name "$stack" &
  pids+=($!)
done

failed=0
for index in ${!pids[@]+"${!pids[@]}"}; do
  if ! wait "${pids[$index]}"; then
    echo "Could not delete ${doomed[$index]}"
    failed=1
  fi
done

# Asset buckets are retained and Lambda log groups are not part of the stacks, so destroy leaves
# them behind. Sweep them only when no integration stack is left, so a live deploy keeps its own.
remaining=$(aws cloudformation list-stacks \
  --query 'StackSummaries[?starts_with(StackName,`KitOnLambdaInteg-`) && StackStatus!=`DELETE_COMPLETE`].StackName' \
  --output text)

if [ -n "$remaining" ]; then
  echo "Skipping sweep, integration stacks still exist: $remaining"
  exit "$failed"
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

exit "$failed"
