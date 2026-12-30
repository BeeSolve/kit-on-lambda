# How to: Collect Content Security Policy violation reports

> Full working example: https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/infra

Browsers can send a report each time your Content Security Policy (CSP) blocks something. The `cspReporting` option of the `SvelteKit` construct deploys an endpoint for these reports on the same CloudFront domain, aggregates them in DynamoDB and shows them on a CloudWatch dashboard. It is off by default.

## When to use this

- You roll out a strict CSP (see [Strict CSP](./strict-csp.md)) and want to see what it blocks in production
- You want counts per directive and blocked origin, not a stream of raw reports
- You do not want a third-party reporting service or a CORS setup

## Steps

### 1. Enable the endpoint

```ts
import { SvelteKit } from "kit-on-lambda/cdk";

const site = new SvelteKit(this, "Site", {
  runtime: "node",
  cspReporting: true, // or an options object, see below
});

// site.cspReporting.table, .handler and .dashboard are available for further wiring
```

`SvelteKit` creates the `CspReporting` construct and calls `addToDistribution` for you. If you create `CspReporting` yourself, you must call `addToDistribution(distribution)` too. It adds the `/_csp-report` behavior and sets the `ORIGIN_TOKEN` environment variable on the report function. Without it the function throws at init (`@beesolve/lambda-function-url-protection` v2 requires the token) and every report fails.

This adds a `/_csp-report` behavior to the distribution, a Lambda function behind a protected Function URL, a DynamoDB table and a dashboard. The behavior allows POST, never caches, accepts only HTTPS and forwards only the `content-type` header (no cookies, no query string). Because the endpoint shares the origin of your site, it needs no CORS.

Options (all optional):

| Option                         | Default        | Description                                                                                      |
| ------------------------------ | -------------- | ------------------------------------------------------------------------------------------------ |
| `retention`                    | 30 days        | How long an aggregated item stays after its last report (DynamoDB TTL)                           |
| `maxBodyBytes`                 | `8192`         | Larger bodies get 413 and are not stored                                                         |
| `maxKeysPerMinute`             | `60`           | Distinct violations one Lambda instance writes per minute                                        |
| `maxWritesPerMinute`           | `300`          | All writes one Lambda instance makes per minute, repeats included. Over the cap: 204, not stored |
| `siteName`                     | construct path | Value of the `Site` metric dimension and of the dashboard filter                                 |
| `reservedConcurrentExecutions` | `5`            | Concurrency cap of the report function. Needs 10 unreserved executions in the account            |
| `removalPolicy`                | `DESTROY`      | Removal policy of the table                                                                      |
| `lambdaProps`                  | none           | Override report function options. Set `reservedConcurrentExecutions: undefined` to drop the cap  |

### 2. Tell browsers where to report

`strictCsp()` accepts the path and adds the directives and the `Reporting-Endpoints` header for you.

```ts
// vite.config.ts
import { strictCsp } from "kit-on-lambda/csp";

export const { csp, headers } = strictCsp({ reportPath: "/_csp-report" });
```

```ts
// CDK
import { ResponseHeadersPolicy } from "aws-cdk-lib/aws-cloudfront";

const responseHeadersPolicy = new ResponseHeadersPolicy(this, "Headers", {
  securityHeadersBehavior: headers.securityHeadersBehavior,
  customHeadersBehavior: headers.customHeadersBehavior,
});
new SvelteKit(this, "Site", { runtime: "node", responseHeadersPolicy, cspReporting: true });
```

Pass both: `securityHeadersBehavior` carries the policy with `report-uri` and `report-to`, and `customHeadersBehavior` carries the `Reporting-Endpoints` header. CloudFront does not accept `Content-Security-Policy` as a custom header.

Without `strictCsp()`, add these yourself:

- `report-uri /_csp-report` to your policy. Browsers send `application/csp-report`.
- `report-to csp-endpoint` to your policy and the response header `Reporting-Endpoints: csp-endpoint="/_csp-report"`. Browsers send `application/reports+json`. `cspReportingEndpointsHeader` from `kit-on-lambda/cdk` holds the header value.

The endpoint accepts both formats. Chromium browsers prefer `report-to` when both are present, and others fall back to `report-uri`.

Reports reach the endpoint only from policies served as a response header. Prerendered pages carry their main policy in a `<meta>` tag, which cannot report, so they report only violations of the header policy. To get reports for them, use [Report-only CSP](./csp-report-only.md).

### 3. Read the dashboard

Open the dashboard whose name is in the CloudFormation resources of `site.cspReporting.dashboard`. It shows violations over time by directive, the top directives of the last 24 hours, ignored and rejected counts, report function errors and throttles, DynamoDB write units, and a Logs Insights table of blocked origins by document path.

The table `site.cspReporting.table` holds one item per violation key with `hits`, `firstSeen`, `lastSeen`, `documentPath`, `directive`, `blockedUri` and `disposition`.

## What is stored

- The document path only. Host, query string and fragment are dropped.
- The blocked URI reduced to an origin, or `inline`, `eval`, `data` or `other`.
- The key is a truncated SHA-256 of document path, directive, blocked URI and disposition, so the same violation updates one item. Each update refreshes the TTL.
- Reports from browser extensions (`chrome-extension:`, `moz-extension:`, `safari-extension:` and similar, as blocked URI or source file) are counted as ignored and not stored.
- Metrics go to the `KitOnLambda/Csp` namespace as CloudWatch embedded metric format log lines: `ViolationCount` (dimensions `Site`, `Directive`, `Disposition`), `IgnoredCount` and `RejectedCount` (dimension `Site`). `Site` is set by the construct from `siteName`, never from a request. `Directive` is limited to the standard CSP directive names, and any other value is recorded as `unknown`, so a caller cannot create new metrics. The dashboard shows only the metrics of its own site, so several apps in one account and region do not mix. If you rename `siteName` later, the old metrics stay under the old name until they expire.

## Abuse and cost controls

The endpoint is public by design, so anyone can post to it. These limits bound the damage:

- Body cap (8 KB) and a maximum of 20 reports per request.
- Reserved concurrency (5) caps parallel executions, so a flood is throttled instead of billed without limit.
- Aggregation turns repeated reports into one item. Each Lambda instance writes at most `maxKeysPerMinute` distinct keys and `maxWritesPerMinute` writes per minute. Reports over a limit get 204 and are counted in `RejectedCount`.
- The `Directive` metric dimension takes only standard CSP directive names (`unknown` otherwise), which bounds the number of custom metrics.
- The Function URL is reachable only through CloudFront (origin token), not directly.
- Items expire after the retention period.

An attacker can still fill the table with distinct fake violations up to those limits. For stronger protection attach an AWS WAF web ACL with a rate-based rule to the distribution through `distributionProps.webAclId`. A WAF for CloudFront must be created in `us-east-1`, so the construct does not create one.

## Common Pitfalls

- **No reports appear.** Check that the policy contains `report-uri` or `report-to`, that `Reporting-Endpoints` is set when you use `report-to`, and that your CSP is served as a header.
- **Deploy fails on reserved concurrency.** New accounts can have a low quota. Request a quota increase or set `reservedConcurrentExecutions: undefined` in `lambdaProps`.
- **Basic authentication.** When `basicHttpAuthentication` is set on `SvelteKit`, the `/_csp-report` behavior runs the same viewer-request function, so the endpoint is not open on a protected site. Browsers send reports from a page with the credentials they already hold for the origin. If you use `CspReporting` on its own, pass `addToDistribution(distribution, { viewerRequestFunction })` to get the same guard.
- **Report function crashes at init.** `addToDistribution` was not called, so `ORIGIN_TOKEN` is missing. See step 1.
- **Counts differ from page views.** One page view can produce several reports, and browsers deduplicate some of them.

## See Also

- [Strict CSP](./strict-csp.md)
- [Report-only CSP](./csp-report-only.md)
- [Getting Started](./getting-started.md)
