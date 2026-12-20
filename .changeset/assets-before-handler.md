---
"kit-on-lambda": patch
---

Fix missing client chunks during a deploy. The `SvelteKit` construct now uploads the client and prerendered files before it updates the handler, so new pages no longer reference files that are not in the bucket yet (CloudFront answered `403` and the app did not start). Files of the previous build are kept until the next deploy, so tabs opened before a deploy keep loading their chunks, and older files are deleted after the handler and the distribution are updated. Uses `StagedBucketDeployment` from `@beesolve/cdk-constructs`, which is upgraded to `^3.1.0`.
