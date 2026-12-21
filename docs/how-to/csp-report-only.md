# How to: Report-only CSP for prerendered pages

> Full working example: https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/infra (`csp-reporting-stack.ts`)

SvelteKit writes the Content Security Policy of a prerendered page into a `<meta>` tag. Browsers do not send violation reports for a policy in a `<meta>` tag, and a `<meta>` tag cannot carry `Content-Security-Policy-Report-Only`. This guide adds a `Content-Security-Policy-Report-Only` response header to prerendered pages, so you can see what a policy would block (see [CSP Reporting](./csp-reporting.md)) before you enforce it. The header is separate from the enforcing `<meta>` policy that Kit writes. Both apply to the page.

The header comes from a CloudFront Function on the viewer response. It reads a base policy and the script and style hashes of each page from a CloudFront KeyValueStore. A flag in the store switches the header on and off without a deployment.

## When to use this

- You want to try a stricter policy on prerendered pages and collect reports first
- You want to switch the header off in production without a deployment
- Your prerendered pages have a `<meta>` CSP (see [Strict CSP](./strict-csp.md))

## Steps

### 1. Set the adapter option

The adapter writes `csp-report-only.json` next to the build output. It holds the base policy and the hashes of every prerendered page. Nothing is written when the option is not set.

```ts
// vite.config.ts
import adapter from "kit-on-lambda";
import { strictCsp } from "kit-on-lambda/csp";

const { csp } = strictCsp({ reportPath: "/_csp-report" });

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({
        csp: {
          prerenderedReportOnly: {
            directives: {
              "default-src": ["self"],
              "script-src": ["self"],
              "style-src": ["self"],
              "img-src": ["self", "data:"],
            },
            reportUri: "/_csp-report",
          },
        },
      }),
      csp,
    }),
  ],
});
```

Use the SvelteKit spelling for sources (`self`, `none`). The adapter quotes keyword sources. The adapter merges the script hashes of a page into `script-src` and the style hashes into `style-src` of the policy for that page. `directives` must contain both `script-src` and `style-src`, and the build fails without them. A directive made of hashes only would replace the `default-src` fallback, so every same-origin script and style would be reported. Use `reportUri` and `reportTo` for the report target. Do not put `report-uri` or `report-to` into `directives`. Values must not contain `;`, `,`, quotes or whitespace.

`strictCsp()` sets `default-src 'self'` in the policy of the `<meta>` tag, but the report-only policy is separate and comes only from `directives`. Add `default-src` there yourself, as in the example, so that directives you leave out fall back to `'self'` as they do in the enforced policy.

The options work the same in `kit-on-lambda/bun`.

### 2. Enable the construct prop

```ts
import { SvelteKit } from "kit-on-lambda/cdk";

const site = new SvelteKit(this, "Site", {
  runtime: "node",
  cspReporting: true,
  cspReportOnly: true, // or { enabled: false, allowPrefixes: ["/docs/"] }
});

// site.cspReportOnly.store and .function are available for further wiring
```

| Option          | Default         | Description                                                                                          |
| --------------- | --------------- | ---------------------------------------------------------------------------------------------------- |
| `enabled`       | `true`          | Initial value of the `__flag` key. A later deployment rewrites it only when this value changes       |
| `allowPrefixes` | all prerendered | Request path prefixes (for example `/docs/`) that get the header. Initial value of the `__allow` key |

The construct throws at synth time when `csp-report-only.json` is missing in `buildDirectory`. Set the adapter option and build again.

The construct creates an empty KeyValueStore, a CloudFront Function (JS 2.0 runtime) and a custom resource that fills the store. It attaches the function to the viewer response of the static behaviors that serve prerendered pages. It never attaches it to the default behavior or to `/_csp-report`.

### 3. Send the reports somewhere

`reportUri: "/_csp-report"` points the reports at the endpoint of `cspReporting: true`. The endpoint accepts `report-uri` reports. For `report-to`, set `reportTo: "csp-endpoint"` and add the `Reporting-Endpoints` header with `strictCsp({ reportPath: "/_csp-report" })` as described in [CSP Reporting](./csp-reporting.md). Report-only reports have the disposition `report`, so they show up separately on the dashboard.

## Switch the header off and on

The flag is the `__flag` key of the store (`on` or `off`). A change reaches the edge locations in about 1 to 2 minutes. Find the store ARN in the stack outputs or from `site.cspReportOnly.store.keyValueStoreArn`.

```bash
ETAG=$(aws cloudfront-keyvaluestore describe-key-value-store \
  --kvs-arn "$KVS_ARN" --query ETag --output text)

aws cloudfront-keyvaluestore put-key \
  --kvs-arn "$KVS_ARN" --key __flag --value off --if-match "$ETAG"
```

The store data plane needs SigV4a signing. The AWS CLI supports it only with the `awscrt` Python package installed (the official CLI installers include it). Each write returns a new ETag, so read the ETag again before the next `put-key`.

To limit the header to some paths, put a JSON array of prefixes into `__allow`, for example `--key __allow --value '["/docs/"]'`. Delete the key to cover all pages.

The flag and the allow list survive deployments. A deployment writes `__flag` and `__allow` only when the store is created, when the key is missing, or when the `enabled` or `allowPrefixes` prop changed since the last deployment. Operator edits stay otherwise.

## How it behaves

- **Fail open.** The function wraps everything in `try`/`catch`. A missing key, a store error or bad data returns the response unchanged. A missing `__flag` counts as off.
- **Only URLs that reach S3.** The header is added when the request path equals the key of a page, for example `/prerendered.html` or `/docs/index.html`. Extensionless paths such as `/prerendered` and the path `/` go to the Lambda behavior, so they get no header. Today the Lambda answers `404` for an extensionless path of a prerendered page. That is existing behavior and not changed here.
- **Own policy, not Kit's.** The report-only policy is built from `directives` of the adapter option. It is not derived from `kit.csp`.
- **Staged deployment.** The store is filled before the new HTML is uploaded. The previous build's keys stay until the next deployment, so open pages keep matching. A new key needs about 1 to 2 minutes to reach all edge locations and the stack does not wait for it, so the first requests for new HTML can miss the hashes and report spurious violations or get no header ([ADR 012](https://github.com/BeeSolve/kit-on-lambda/blob/main/docs/adr/012-csp-report-only-kvs.md)).

## Limits

| Limit                         | Value                                                                  |
| ----------------------------- | ---------------------------------------------------------------------- |
| CloudFront Function code size | 10 KB (the shipped function is a fixed template)                       |
| Key (page path)               | 512 bytes                                                              |
| Value (hashes of one page)    | 1 KB. A page above it is skipped with a build warning                  |
| Store size                    | 5 MB for two builds (the adapter warns above 2.5 MB for the JSON file) |
| One update request            | 50 keys or 3 MB. The sync step batches for you                         |

## Cost

CloudFront bills one function invocation per request that matches an attached behavior, plus the KeyValueStore reads of those requests. The function runs for every request to a prerendered page URL, also when the flag is off, because it has to read the flag first.

## Dynamic pages

The adapter cannot switch the header per request for pages that the Lambda renders. SvelteKit can send a report-only header for them with `kit.csp.reportOnly` (it adds the nonce or hashes itself, see [Strict CSP](./strict-csp.md)). To switch it at runtime, set the header in a `handle` hook instead. With `kit.csp.mode` set to `nonce` or `auto`, Kit already puts a nonce into the scripts it renders and lists it in its own `content-security-policy` header. Your report-only policy has to allow those scripts as well, or every page reports them. The hook below copies the `script-src` of that header into the report-only value.

```ts
// src/hooks.server.ts
import type { Handle } from "@sveltejs/kit";

export const handle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  if (process.env.CSP_REPORT_ONLY !== "on") return response;

  const enforced = response.headers.get("content-security-policy") ?? "";
  const scriptSrc = enforced.split(";").find((part) => part.trim().startsWith("script-src"));
  const policy = [
    "default-src 'self'",
    "img-src 'self' data:",
    scriptSrc?.trim() ?? "script-src 'self'",
    "report-uri /_csp-report",
  ].join("; ");
  response.headers.set("content-security-policy-report-only", policy);
  return response;
};
```

Pick the flag source that suits you: an environment variable of the Lambda function (a change needs a deployment or a configuration update), a cookie, or a lookup of your own.

## Common Pitfalls

- **Build error about `csp-report-only.json`.** Set `csp.prerenderedReportOnly` in the adapter options and build again.
- **No header on a page.** Check that the URL ends in `.html`, that `__flag` is `on`, that `__allow` (if set) matches, and wait 1 to 2 minutes after a change.
- **Many reports for inline styles.** Report-only uses your base policy, which can be stricter than the `<meta>` policy. That is the point, but start with a base close to the enforcing one.
- **`put-key` fails with a signing error.** Install `awscrt` for the AWS CLI.

## See Also

- [Strict CSP](./strict-csp.md)
- [CSP Reporting](./csp-reporting.md)
- [Getting Started](./getting-started.md)
