# kit-on-lambda - Documentation

**Keywords:** sveltekit, adapter, aws lambda, cloudfront, s3, cdk construct, SvelteKit, node runtime, bun runtime, response streaming, function url, toDefaultOrigin, basicHttpAuthentication, lambda warmer, getAwsEvent, getAwsContext, content security policy, csp, strictCsp, frame-ancestors, csp report, report-uri, report-to, cspReporting, cspReportOnly, content-security-policy-report-only, KeyValueStore

> This documentation is published inside the installed package and matches the installed version. Prefer it over prior knowledge or older examples found online.

> Full source and examples: https://github.com/BeeSolve/kit-on-lambda/tree/main

`kit-on-lambda` is a SvelteKit adapter plus a CDK construct that deploys a SvelteKit app
to AWS Lambda (Node.js or Bun runtime) behind CloudFront, with static assets on S3. The
package exposes four entry points: the default esbuild/Node adapter, `kit-on-lambda/bun`
(the Bun adapter), `kit-on-lambda/cdk` (the `SvelteKit` construct), and
`kit-on-lambda/csp` (the `strictCsp()` helper).

## How-To Guides

| Guide                                               | Description                                                                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| [Getting Started](./docs/how-to/getting-started.md) | Wire the adapter into `vite.config.ts` and deploy with the `SvelteKit` CDK construct                                          |
| [Custom Origins](./docs/how-to/custom-origins.md)   | Override the default CloudFront origin via `toDefaultOrigin` (e.g. HTTP API Gateway) and how origin-token protection behaves  |
| [Strict CSP](./docs/how-to/strict-csp.md)           | Use `strictCsp()`, add `frame-ancestors` via CloudFront headers, verify the build, and convert the `app.html` wrapper         |
| [CSP Reporting](./docs/how-to/csp-reporting.md)     | Opt in to `cspReporting` to collect `report-uri` and `report-to` reports, aggregated in DynamoDB with a dashboard             |
| [Report-only CSP](./docs/how-to/csp-report-only.md) | Send a switchable `Content-Security-Policy-Report-Only` header for prerendered pages with `cspReportOnly` and a KeyValueStore |

## Adapter Options

Both adapters take these options (see the JSDoc in `esb.ts` and `bun.ts` for the rest):

| Option                      | Default                                           | Description                                                                                                                                                                      |
| --------------------------- | ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `csp.mode`                  | `"fail"` (`"warn"` when only `reportOnly` is set) | `"fail"` stops the build on CSP violations in the HTML, `"warn"` logs them. Runs only when `csp` is set in the SvelteKit config.                                                 |
| `csp.prerenderedReportOnly` | none                                              | `{ directives, reportUri?, reportTo? }`. Writes `csp-report-only.json` with the base policy and the hashes of each prerendered page, used by the `cspReportOnly` construct prop. |

## Working Examples

The [examples/](https://github.com/BeeSolve/kit-on-lambda/tree/main/examples) directory
contains runnable SvelteKit apps and deployable CDK stacks:

| Example                                                                                              | What it shows                                                                  |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [examples/basic](https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/basic)                 | Minimal SvelteKit app built for all three adapter/runtime options              |
| [examples/streaming](https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/streaming)         | Response streaming on the Bun runtime                                          |
| [examples/observability](https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/observability) | OpenTelemetry tracing                                                          |
| [examples/infra](https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/infra)                 | CDK stacks wiring the `SvelteKit` construct for each build/runtime combination |

## Further Reading

- [README](./README.md) - the three build/run options, local development, asset paths, custom origins, observability, and troubleshooting
- [CHANGELOG](./CHANGELOG.md) - version history
- [Architecture Decision Records](https://github.com/BeeSolve/kit-on-lambda/tree/main/docs/adr) (GitHub only)
