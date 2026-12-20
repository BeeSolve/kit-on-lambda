---
"kit-on-lambda": patch
---

Fix the first deploy after upgrading to 2.4.2. CloudFormation deletes the previous asset `BucketDeployment` in the cleanup phase, and CDK's handler invalidates the distribution during that delete. The new upload no longer has that permission, so the delete failed with `AccessDenied` and was retried for several minutes. The asset deployment role can now invalidate the construct's own distribution again.
