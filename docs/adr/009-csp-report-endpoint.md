# ADR 009: Same-origin CSP report endpoint with DynamoDB aggregation and EMF metrics

## Status

Accepted

## Context

A strict CSP (ADR 008) breaks pages in ways only real browsers reveal. Browsers report
violations by POST to a URL from `report-uri` (`application/csp-report`) or from a
`Reporting-Endpoints` header named in `report-to` (`application/reports+json`). Apps need
somewhere to receive these reports without running a separate service.

Reports are untrusted input from the public internet. A page view can produce many
reports, and browser extensions add a lot of noise (`chrome-extension://` and similar).

## Decision

1. **Opt-in, same origin.** `cspReporting` on the `SvelteKit` construct (or the
   `CspReporting` construct with `addToDistribution`) adds a `/_csp-report` CloudFront
   behavior. Same origin avoids CORS and third-party domains in `connect-src`. Without the
   option nothing is created.
2. **A small dedicated Lambda.** The handler lives in `files/csp-report/handler.ts` and is
   bundled at build time into `dist/files/csp-report/handler.js`. The AWS SDK is left
   external because the Lambda runtime provides it, so consumers need no extra dependency.
   The function is separate from the app function so a report flood cannot starve page
   rendering.
3. **Reuse `@beesolve/lambda-function-url-protection`.** The package sends a secret
   `x-origin-token` from CloudFront and the handler is wrapped in `protectHandler`. This does
   not make the endpoint private (browsers must reach it through CloudFront) but stops
   anyone from bypassing CloudFront and its WAF by calling the Function URL directly.
4. **POST via `ALLOW_ALL`.** CDK offers only GET/HEAD, GET/HEAD/OPTIONS and all methods.
   The handler returns 405 for everything except POST.
5. **Aggregate, do not store raw reports.** The DynamoDB key is a truncated SHA-256 of
   document path, directive, blocked URI and disposition. An `UpdateItem` with `ADD hits`
   keeps one item per violation and refreshes a TTL attribute. Storage is bounded by the
   number of distinct violations, not by traffic. Paths drop host, query and fragment, and
   blocked URIs are reduced to origins, for privacy.
6. **Drop extension noise.** Extension schemes in the blocked URI or source file are counted
   as `IgnoredCount` and never stored.
7. **EMF metrics, not `PutMetricData`.** The handler writes one embedded metric format line
   per report to stdout. CloudWatch extracts the metrics from logs, so the function needs no
   `cloudwatch:PutMetricData` permission and no extra network call. The same lines carry the
   document path and blocked origin, which a Logs Insights widget aggregates.
8. **Least privilege.** The function role gets only `dynamodb:UpdateItem` on the table.
9. **Abuse controls without a WAF.** Body cap, a report count cap, reserved concurrency,
   aggregation, a per-instance per-minute key budget and a per-instance per-minute write cap
   (repeats of one key count). Reports over a cap get 204 and count as `RejectedCount`. The
   `Directive` metric dimension is limited to standard CSP directive names (`unknown`
   otherwise), because every distinct dimension value is a billed custom metric. A WAF rate rule is documented
   through `distributionProps.webAclId` and not created, because a CloudFront web ACL must
   live in `us-east-1`, outside the stack of most users.
10. **No custom UI.** A CloudWatch dashboard and the DynamoDB table cover reading reports.
    A UI would add an authenticated surface and a frontend to maintain.
11. **`strictCsp({ reportPath })`.** Adds `report-uri`, `report-to csp-endpoint` and the
    `Reporting-Endpoints` header so the pieces fit without hand-written strings.

## Consequences

- The endpoint is public. A determined attacker can create distinct fake violations up to
  the per-instance and concurrency limits, which bounds cost but can fill the table with junk
  until it expires.
- Reserved concurrency needs 10 unreserved executions in the account. Accounts with a low
  quota must drop the cap, which removes one abuse control.
- Per-instance key budgets are approximate: each warm instance counts separately.
- Prerendered pages report only violations of the header policy, because a `<meta>` policy
  cannot carry `report-uri` or `report-to`. A later release addresses report-only policies for
  prerendered pages.
- All metrics carry a `Site` dimension that the construct sets from `siteName` (default: the
  construct path), and the dashboard filters on it, so two sites in one account and region do
  not mix. The value never comes from a request.
- `addToDistribution` is mandatory: it sets `ORIGIN_TOKEN`, which protection v2 requires at
  init. `SvelteKit` calls it. With `basicHttpAuthentication` the same viewer-request function
  guards the `/_csp-report` behavior.
- The consumer-facing handler is prebuilt. Overriding it requires `handlerDirectory`.
