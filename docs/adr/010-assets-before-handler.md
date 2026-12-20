# ADR 010: Upload assets before the handler, delete old files after it

## Status

Accepted

## Context

The `SvelteKit` construct deployed the client files with one `BucketDeployment` that also
invalidates the distribution. Because it references the distribution, CloudFormation ran it
after the handler and distribution updates. For the seconds in between, the new handler
rendered HTML that referenced new `_app/immutable/*` chunks that were not in the bucket yet.
The REST S3 origin (ADR 006) answered `403`, the app script never ran, and the page showed
server-rendered HTML with no client behavior. With a distribution change in the same deploy the
window was more than 2 minutes. This was observed in a production deployment.

The deployment also used the default `prune: true`, which deletes files that are not in the
new build. A tab that was opened before the deploy and lazily loads a chunk of the old build
then gets `403` too.

Making the handler depend on that deployment is not possible: the deployment depends on the
distribution, and the distribution depends on the handler through its origin. Keeping every old
file (`prune: false` only) grows the bucket without limit, and an S3 lifecycle rule cannot clean
it because unchanged files that are still in use keep their original upload date.

## Decision

Use `StagedBucketDeployment` from `@beesolve/cdk-constructs` (its ADR-004):

- `upload` uploads the client and prerendered files without deleting and without a
  distribution. The handler depends on it.
- `finalize` runs after the handler and the distribution. It checks the uploaded files against
  a synth-time manifest (size, and the MD5 when the ETag is one), deletes files that are in
  neither this nor the previous deployment's manifest, and invalidates the distribution.

## Consequences

- No more `403` for a new chunk during a deploy.
- Tabs opened on the previous build keep loading their chunks until the next deploy.
- The bucket holds at most the files of two builds.
- Non-hashed files such as `_app/version.json` switch at upload, shortly before the handler.
  An old tab that sees the new version reloads and may still get the old handler for a few
  seconds; it sees the new build on its next check.
- The construct owns the whole asset bucket and deletes objects it did not upload.
- CDK's `BucketDeployment` handler role keeps `cloudfront:CreateInvalidation` on the
  distribution (separate policy). The handler of the deployment from before this change
  invalidates during its delete, which runs in the cleanup phase of the first deploy after the
  upgrade. The policy is only needed for that one deploy per stack and is removed in
  3.0.0, whose release notes ask to upgrade to the latest 2.x and deploy once first.
