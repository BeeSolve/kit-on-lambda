# ADR 012: Report-only CSP for prerendered pages with a KeyValueStore and a viewer-response function

## Status

Accepted

## Context

SvelteKit writes the CSP of a prerendered page into a `<meta http-equiv>` tag (ADR 008).
Browsers ignore `report-uri` and `report-to` there, and the `<meta>` tag does not support
`Content-Security-Policy-Report-Only`. So the report endpoint of ADR 009 never receives
reports for prerendered pages, and an operator cannot try a stricter policy on them.

A report-only policy must be a response header, must contain the script and style hashes of
the page, and should be switchable without a deployment. The hashes differ per page and are known
only after the build.

## Alternatives

- **CloudFront response headers policy.** It applies one set of headers to a behavior. It
  cannot vary by path, so it cannot carry per-page hashes.
- **S3 object metadata.** S3 does not turn metadata into a `Content-Security-Policy`
  response header. Only a fixed set of headers (content type, cache control and others) is
  mapped.
- **Lambda@Edge.** It can do the job, but it costs more per request, runs in regional edge
  caches with a slower cold start, and needs the `us-east-1` replication and cleanup
  handling. A CloudFront Function is enough here.
- **Hashes inside the function code.** It works, but the code limit is 10 KB, and every
  hash change would deploy a new function, which takes longer to propagate than a store
  update and cannot hold the flag.
- **KeyValueStore filled by `ImportSource`.** A spike showed it is create-only. The update
  handler of `AWS::CloudFront::KeyValueStore` has no S3 permission, and changing
  `ImportSource` in a stack update failed with "CloudFormation cannot update a stack when a
  custom-named resource requires replacing". The content could not be refreshed on the next
  deployment.
- **KeyValueStore filled by a custom resource.** Chosen.

## Decision

1. **Build time.** With the adapter option `csp.prerenderedReportOnly`, the adapter reads the
   `<meta>` CSP of each prerendered `.html` file and writes `csp-report-only.json`
   (`{ version: 1, base, pages }`). A page key is the request path, a value is
   `"<script hashes>|<style hashes>"`. Entries over the key (512 B) or value (1 KB) limits are
   skipped with a warning.
2. **Store.** The `SvelteKit` construct (prop `cspReportOnly`) creates an empty
   `KeyValueStore`. A custom resource (`files/csp-report-only/sync.ts`) reads the JSON map
   from an S3 asset and writes the store. It writes only changed values, deletes keys that
   are in neither this nor the previous build, and sends at most 50 keys or 3 MB per
   `UpdateKeys` call. It takes the ETag from `DescribeKeyValueStore` and the previous
   `UpdateKeys` response, and retries on ETag conflicts. Delete is a no-op.
3. **Reserved keys.** `__base` (the base policy) is rewritten on every change. `__flag`
   (`on` or `off`) and `__allow` (a JSON array of path prefixes) are written on create, when
   missing, or when the matching prop changed. Otherwise they are never overwritten, so an
   operator value survives deployments.
4. **Function.** A fixed CloudFront Function (`files/csp-report-only/function.js`, JS 2.0
   runtime, well below 10 KB) runs on the viewer response. It checks the flag and the allow
   list, looks up the request path, merges the hashes into `script-src` and `style-src` of
   the base, and sets `content-security-policy-report-only`. Any error leaves the response
   unchanged (fail open). It keeps `catch (error)` bindings, because the JS 2.0 runtime
   rejects `catch {`.
5. **Attachment.** The function is attached to the viewer response of the static route
   behaviors that match a page key. It is not attached to the default behavior or to
   `/_csp-report`.
6. **SigV4a.** The store data plane requires SigV4a. The runtime-provided SDK of the Lambda
   fails with "Neither CRT nor JS SigV4a implementation is available". The sync handler is
   bundled with `@aws-sdk/client-cloudfront-keyvaluestore` and the pure JavaScript
   `@aws-sdk/signature-v4a` (about 1 MB, 206 KB zipped). Only `@aws-sdk/client-s3` stays
   external. Both packages are development dependencies, so consumers install nothing.

## Ordering with the staged deployment (ADR 010)

The order is: store, sync, asset upload, handler, distribution with the function, finalize.
The asset upload depends on the sync, so the hashes of the new build are in the store before
the new HTML is in the bucket. The sync keeps the entries of the previous build, so tabs and
caches on the previous HTML still match until the next deployment. The store holds the keys
of at most two builds.

The stack does not wait for edge propagation. `UpdateKeys` returns before all edge locations
have the new keys, so during the first minutes after a deployment a request for new HTML may
get no header or the hashes of an older build, which can report spurious violations. The
function fails open, so this never blocks a page. We accept this window instead of polling
the store.

## Consequences

- Prerendered pages get a report-only header that can be switched off in about 1 to 2
  minutes with one `put-key` call, no deployment.
- Only URLs that reach S3 get the header. Extensionless prerendered paths (`/prerendered`)
  and `/` go to the Lambda, which today answers `404` for them. This is existing behavior
  and out of scope.
- Dynamic pages are not covered. The adapter has no per-request switch. The how-to describes
  a `handle` hook.
- Each request to an attached behavior costs one function invocation and a few store reads,
  also when the flag is off.
- The construct throws when `csp-report-only.json` is missing, so a missing adapter option
  is a synth error.
- The report-only policy is separate from Kit's enforcing meta tag and is not derived from
  `kit.csp`.
- Limits: function code 10 KB, key 512 B, value 1 KB, store 5 MB. The store holds two
  builds, so the adapter warns when `csp-report-only.json` exceeds 2.5 MB.
- The adapter requires `script-src` and `style-src` in the base directives.
- `@aws-sdk/signature-v4a` is pinned to a different minor line than the KeyValueStore client.
  The AWS integration test exercises the bundled handler, so run it after each SDK bump.
- The sync function needs `DescribeKeyValueStore`, `ListKeys` and `UpdateKeys` on the store only. The deployer needs no `cloudfront-keyvaluestore` permission, because creating the store is covered by `cloudfront:*`.
- Operators who flip the flag with the AWS CLI need `awscrt` for SigV4a.
