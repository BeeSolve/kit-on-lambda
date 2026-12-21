# kit-on-lambda

[![npm version](https://img.shields.io/npm/v/kit-on-lambda)](https://www.npmjs.com/package/kit-on-lambda)
[![license](https://img.shields.io/npm/l/kit-on-lambda)](./LICENSE)

SvelteKit adapter for AWS Lambda — deploy to Node.js or Bun runtimes, bundled with esbuild or Bun, behind CloudFront.

By default the construct uses a Lambda Function URL as the CloudFront origin (with response streaming). You can override this with any custom origin via the `toDefaultOrigin` prop — for example, an HTTP API Gateway when you need a Lambda authorizer.

Three build/runtime configurations are supported:

| Option      | Build tool | Lambda runtime                 |
| ----------- | ---------- | ------------------------------ |
| 1 (default) | esbuild    | Node.js                        |
| 2           | Bun        | Bun (customer-managed runtime) |
| 3           | Bun        | Node.js                        |

## Installation

```bash
npm i kit-on-lambda aws-cdk aws-cdk-lib constructs
# or
bun i kit-on-lambda aws-cdk aws-cdk-lib constructs
```

To access the raw AWS event and context from inside your SvelteKit handlers, also install:

```bash
npm i @beesolve/lambda-fetch-api
# or
bun i @beesolve/lambda-fetch-api
```

[`@beesolve/lambda-fetch-api`](https://www.npmjs.com/package/@beesolve/lambda-fetch-api) provides `getAwsEvent()` / `getAwsContext()` backed by `AsyncLocalStorage`.

## Architecture

SvelteKit is deployed to AWS Lambda behind CloudFront. Static assets are served from an S3 bucket.

On deploy, all client files are uploaded before the handler is updated, so new pages never reference a missing file. Files of the build before are kept until the next deploy, so open tabs on it keep loading their chunks, and older files are deleted after the handler and the distribution are updated ([ADR 010](./docs/adr/010-assets-before-handler.md)).

```mermaid
graph LR
    Client --> CloudFront
    CloudFront -->|static assets| S3[S3 Bucket]
    CloudFront -->|dynamic requests| FnUrl[Function URL]
    FnUrl --> Lambda[Lambda - SvelteKit]
```

## Public origin (`ORIGIN`)

CloudFront does not forward the viewer `Host` header to the Function URL, so the Lambda sees the Function
URL host. Set the `ORIGIN` environment variable on the handler to the public origin of the site. Without
it, SvelteKit's CSRF check rejects `POST` requests (remote functions, forms) with 403, because the browser
`Origin` differs from the request URL origin built by `@beesolve/lambda-fetch-api` (2.2.0 and later; earlier
versions took the host from the `Origin` header, which disabled the CSRF check).

```ts
const site = new SvelteKit(this, "Site", { runtime: "bun" });
site.handler.addEnvironment("ORIGIN", "https://example.com");
```

With a custom domain, use that domain. The default `*.cloudfront.net` domain is only known after the first
deploy, and referencing it from the handler would be a circular dependency, so either use a custom domain
or set the known domain as a plain string after the first deploy.

## Local development

The adapter only affects the **build/deploy** output. Locally you run the app as a
normal SvelteKit project with Vite — there is no Lambda, CloudFront, or S3 involved:

```bash
bun run dev        # or: npm run dev / vite dev
```

If you use Bun and load env vars from a file, wire it into the `dev` script so it is
applied automatically:

```json
{
  "scripts": {
    "dev": "bun --env-file=.env.local vite dev"
  }
}
```

### The AWS event/context is not available under `vite dev`

`getAwsEvent()` / `getAwsContext()` (from
[`@beesolve/lambda-fetch-api`](https://www.npmjs.com/package/@beesolve/lambda-fetch-api))
are backed by an `AsyncLocalStorage` store that is only populated **inside a real
Lambda invocation** (via `runWithAwsContext` in the adapter's handler). Under
`vite dev` there is no invocation, so calling them throws
`NotInHandlerContextError: getAws* called outside of a handler invocation.`

Guard any code that reads them so it has a local fallback. `import.meta.env.DEV` is
`true` under `vite dev` and compiled out of the production build:

```ts
// hooks.server.ts
import { getAwsEvent } from "@beesolve/lambda-fetch-api";

export const handle: Handle = async ({ event, resolve }) => {
  if (import.meta.env.DEV) {
    // Local dev: no Lambda context — inject whatever the app needs.
    event.locals.session = devSession;
  } else {
    const awsEvent = getAwsEvent(); // safe: only runs inside a real invocation
    // ...derive locals from the authorizer/event...
  }
  return resolve(event);
};
```

Services that build on this adapter often expose a dev fallback so you do not have to
write this yourself — e.g. [`@beesolve/auth-service`](https://www.npmjs.com/package/@beesolve/auth-service)'s
`createSessionHandle({ fallbackSession })` injects a session automatically when not
running in Lambda. For a full end-to-end walkthrough of running auth-service with this
adapter locally, see
[auth-service how-to: local development with kit-on-lambda](https://github.com/beesolve/packages/blob/main/packages/service-auth/docs/how-to/local-development-with-kit-on-lambda.md).

## Option 1 — build with esbuild, run on Node.js runtime

The default adapter. Uses esbuild to bundle the server and deploys to the official Node.js Lambda runtime.

```ts
import { sveltekit } from "@sveltejs/kit/vite";
// vite.config.ts
import adapter from "kit-on-lambda";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      // Emit root-absolute asset paths so nested routes load assets correctly.
      // See "Asset paths" for the CloudFront-URL alternative.
      paths: { relative: false },
    }),
  ],
});
```

> [!NOTE]
> Setting `paths.assets` to the CloudFront URL is **optional**. See
> [Asset paths](#asset-paths--pathsrelative-vs-pathsassets) below for the
> trade-offs and for a configuration that does not require knowing the
> distribution URL at build time. If you do set `paths.assets`, also add the
> same URL to `csrf.trustedOrigins` and set `paths.origin`.

### Asset paths — `paths.relative` vs `paths.assets`

SvelteKit references built assets (`/_app/...`, `favicon`, etc.) from every rendered
page. How those references are written matters here, because the app is served
**dynamically** from the Lambda: a page at `/domains` and a page at `/` are produced by
the same handler, but the browser resolves relative URLs against the current path.

The `SvelteKit` construct always adds a CloudFront behavior for each static asset
directory (`/_app/*`) and top-level static file, pointing them at the S3 bucket. So any
**root-absolute** asset URL (`/_app/...`) is served straight from S3 regardless of which
route requested the page — no build-time knowledge of the distribution URL is needed.

You have two ways to make SvelteKit emit URLs that work behind this setup:

#### Recommended: `paths.relative: false` (no CloudFront URL required)

```ts
// vite.config.ts
sveltekit({
  adapter: adapter(),
  // Emit root-absolute asset paths (/_app/...) instead of relative (./_app/...).
  paths: { relative: false },
});
```

With this, SvelteKit writes `/_app/...`, which CloudFront routes to S3 via the behaviors
the construct sets up. You do **not** need the distribution URL at build time, which
avoids the first-deploy chicken-and-egg problem (the CloudFront URL does not exist until
after the first `cdk deploy`). This is the simplest correct configuration for a
single-distribution deployment.

#### Alternative: `paths.assets` = CloudFront URL

```ts
// vite.config.ts
const originUrl = "https://{distributionId}.cloudfront.net";

sveltekit({
  adapter: adapter(),
  paths: { assets: originUrl, origin: originUrl },
  csrf: { trustedOrigins: [originUrl] },
});
```

This rewrites every asset URL to an absolute `https://{distributionId}.cloudfront.net/_app/...`.
Use it when you serve assets from a **different** origin/domain than the app, or when you
need fully-qualified asset URLs (e.g. embedding the app under another domain). Because
the URL must be baked in at build time, you have to deploy once to learn the distribution
URL, then set it and redeploy. When you set `paths.assets`, add the same URL to
`csrf.trustedOrigins` and set `paths.origin` so v3's always-on CSRF check accepts
cross-origin form and remote-function submissions.

> [!WARNING]
> Do **not** leave `paths.relative` at its default (`true`) without setting
> `paths.assets`. SvelteKit then emits `./_app/...`, which the browser resolves against
> the current route depth — e.g. a page at `/domains` requests `/domains/_app/...`, which
> 404s and drops all styling/scripts on nested routes. Use either option above.

```ts
import { App, Stack, type Environment } from "aws-cdk-lib";
// app.ts
import { SvelteKit } from "kit-on-lambda/cdk";

const env: Environment = {
  account: "your-account-id",
  region: "your-preferred-region",
};

const app = new App();
const stack = new Stack(app, "YourSite", { env });

const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "node",
});
```

Add the CDK script to your `package.json`:

```json
{
  "scripts": {
    "dev": "vite dev",
    "build": "vite build",
    "cdk": "cdk --app \"node --experimental-strip-types app.ts\" --profile {your-aws-profile}"
  }
}
```

If you are using `bun` instead of `node`:

```json
{
  "scripts": {
    "dev": "bun run --bun --env-file=./.env vite dev",
    "build": "bunx --bun vite build",
    "cdk": "cdk --app \"bun app.ts\" --profile {your-aws-profile}"
  }
}
```

Deploy:

```bash
bun run build
bun run cdk bootstrap  # only needed the first time
bun run cdk deploy
```

By default the Lambda uses `InvokeMode.RESPONSE_STREAM`. To use buffered responses:

```ts
const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "node",
  invokeMode: InvokeMode.BUFFERED,
});
```

### Accessing the AWS event and context (Node.js runtime)

Install [`@beesolve/lambda-fetch-api`](https://www.npmjs.com/package/@beesolve/lambda-fetch-api) and use `getAwsEvent()` / `getAwsContext()` from anywhere inside a request handler. These are backed by `AsyncLocalStorage` — no request argument needed.

```ts
import {
  getAwsContext,
  getAwsEvent,
  isAPIGatewayProxyEvent,
  isAPIGatewayProxyEventV2,
} from "@beesolve/lambda-fetch-api";
// hooks.server.ts
import type { Handle } from "@sveltejs/kit/hooks";

export const handle: Handle = async ({ event, resolve }) => {
  const awsEvent = getAwsEvent();
  const awsContext = getAwsContext();

  if (isAPIGatewayProxyEvent(awsEvent)) {
    // API Gateway v1 (REST API)
  }
  if (isAPIGatewayProxyEventV2(awsEvent)) {
    // API Gateway v2 / Function URL
  }

  awsContext.getRemainingTimeInMillis();

  return await resolve(event);
};
```

> [!NOTE]
> You do **not** need `ssr.external: ["@beesolve/lambda-fetch-api"]` in your Vite
> config with this adapter. `getAwsEvent()` / `getAwsContext()` rely on a single
> shared `AsyncLocalStorage` store, which only works if the handler and your app
> code reference the same module instance. This adapter builds the Lambda handler
> and SvelteKit's SSR server as **one** bundle, so `@beesolve/lambda-fetch-api` is
> deduplicated into a single module instance and the store is shared
> automatically. (Marking it `ssr.external` was a workaround required by older
> setups where SvelteKit's SSR output and the handler were separate module graphs
> and the package was duplicated, splitting the store.)

## Option 2 — build with Bun, run on Bun runtime

Uses Bun to bundle the server and deploys to the Bun Lambda customer-managed runtime (CMR) via [`@beesolve/lambda-bun-runtime`](https://www.npmjs.com/package/@beesolve/lambda-bun-runtime) v4. Response streaming is supported.

Requirements: `aws-cdk-lib` 2.278.0 or newer and a stack with a concrete region. BeeSolve publishes the runtime in `eu-north-1`, `eu-central-1`, `eu-west-1`, `us-east-1` and `us-west-2`. In any other region, publish your own runtime (see the package docs) and pass its ARN:

```ts
new SvelteKit(stack, "SvelteKit", {
  runtime: "bun",
  lambdaProps: {
    bunRuntime: {
      runtimeArn: "arn:aws:lambda:eu-west-3:123456789012:runtime/bun",
      runtimeAlias: "latest",
    },
  },
});
```

```ts
import { sveltekit } from "@sveltejs/kit/vite";
// vite.config.ts
import adapter from "kit-on-lambda/bun";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ runtime: "bun" }),
      // See "Asset paths" for the CloudFront-URL alternative.
      paths: { relative: false },
    }),
  ],
});
```

```ts
import { App, Stack, type Environment } from "aws-cdk-lib";
// app.ts
import { SvelteKit } from "kit-on-lambda/cdk";

const app = new App();
const stack = new Stack(app, "YourSite", {
  env: { account: "your-account-id", region: "your-preferred-region" },
});

const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "bun",
});
```

By default the Lambda uses `InvokeMode.RESPONSE_STREAM`. To use buffered responses:

```ts
const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "bun",
  invokeMode: InvokeMode.BUFFERED,
});
```

## Option 3 — build with Bun, run on Node.js runtime

Uses Bun as the bundler but targets the official Node.js Lambda runtime. Useful when you want Bun's faster build times without requiring a custom Lambda runtime.

```ts
import { sveltekit } from "@sveltejs/kit/vite";
// vite.config.ts
import adapter from "kit-on-lambda/bun";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({ runtime: "node" }),
      // See "Asset paths" for the CloudFront-URL alternative.
      paths: { relative: false },
    }),
  ],
});
```

```ts
import { App, Stack, type Environment } from "aws-cdk-lib";
// app.ts
import { SvelteKit } from "kit-on-lambda/cdk";

const app = new App();
const stack = new Stack(app, "YourSite", {
  env: { account: "your-account-id", region: "your-preferred-region" },
});

const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "node",
});
```

## Custom origins with `toDefaultOrigin`

The `SvelteKit` construct uses a Function URL as the CloudFront origin by default. You can replace it with any origin by providing a `toDefaultOrigin` factory function.

The default origin sets `ORIGIN_TOKEN` on the handler, which then rejects requests without the matching `x-origin-token` header. With a custom `toDefaultOrigin`, the construct sets `KIT_ON_LAMBDA_CUSTOM_ORIGIN=true` instead, and the handler passes requests through when `ORIGIN_TOKEN` is unset. If your origin sets `ORIGIN_TOKEN` itself (for example `protectedFunctionUrlOrigin`), the token is still enforced. With neither variable set, the handler throws at cold start. See [Custom Origins](./docs/how-to/custom-origins.md).

### HTTP API Gateway origin

Use this when you need a Lambda authorizer at the gateway level (e.g., for session validation). Response streaming is not available with HTTP API Gateway — the Lambda always uses the buffered handler.

```ts
import { App, Stack, type Environment } from "aws-cdk-lib";
import { HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { InvokeMode } from "aws-cdk-lib/aws-lambda";
// app.ts
import { SvelteKit } from "kit-on-lambda/cdk";

const app = new App();
const stack = new Stack(app, "YourSite", {
  env: { account: "your-account-id", region: "your-preferred-region" },
});

const api = new HttpApi(stack, "Api");

const { handler, distribution } = new SvelteKit(stack, "SvelteKit", {
  runtime: "node",
  invokeMode: InvokeMode.BUFFERED,
  toDefaultOrigin: ({ handler }) => {
    const integration = new HttpLambdaIntegration("Integration", handler);

    api.addRoutes({
      path: "/{proxy+}",
      methods: [HttpMethod.ANY],
      integration,
    });
    api.addRoutes({
      path: "/",
      methods: [HttpMethod.ANY],
      integration,
    });

    const apiUrl = new URL(api.apiEndpoint);
    return new HttpOrigin(apiUrl.hostname);
  },
});
```

### With a service that manages the authorizer

When using [`@beesolve/auth-service`](https://www.npmjs.com/package/@beesolve/auth-service), the service manages the HTTP API Gateway, Lambda authorizer, and CloudFront behaviors. See the [auth-service CDK documentation](https://github.com/beesolve/packages/tree/main/packages/service-auth#cdk-setup) for full integration examples with `kit-on-lambda`.

The construct exposes:

- `handler` — the Lambda function.
- `distribution` — the CloudFront distribution.
- `cspReporting` - the [CSP report endpoint](./docs/how-to/csp-reporting.md) resources when the option is set.
- `cspReportOnly` - the KeyValueStore (`store`) and CloudFront Function (`function`) of the [report-only CSP](./docs/how-to/csp-report-only.md) when the option is set.

## Content Security Policy (`kit-on-lambda/csp`)

`strictCsp()` returns a SvelteKit `csp` value with no `unsafe-*` source (mode `auto`: nonces for dynamic pages, hashes for prerendered pages), plus the header-only directives (`frame-ancestors` and others) that browsers ignore in the `<meta>` tag SvelteKit writes into prerendered pages. The policy sets `default-src 'self'`, so frames, media, workers and the manifest need explicit `sources`. `frameAncestors` (default `["self"]`, `["none"]` forbids framing) sets who may embed the app.

```ts
import { sveltekit } from "@sveltejs/kit/vite";
import { strictCsp } from "kit-on-lambda/csp";

const { csp, headers } = strictCsp();
// vite.config.ts: sveltekit({ adapter, csp })
// CDK: new ResponseHeadersPolicy(this, "Headers", { securityHeadersBehavior: headers.securityHeadersBehavior })
```

When `csp` is configured, both adapters check the build output and the app templates for inline `style` attributes, `on*` handlers, `javascript:` URLs, inline code without nonce or hash, and `unsafe-*` or wildcard sources. The adapter option `csp: { mode }` is `"fail"` (the build fails, default when `directives` is set) or `"warn"` (log and continue, default when only `reportOnly` is set). Apps without a `csp` config are not checked. Svelte renders `style:` directives as `style` attributes, so use classes. The default `app.html` wrapper `<div style="display: contents">` needs the same conversion. See [Strict CSP](./docs/how-to/strict-csp.md).

### CSP reports

Set `cspReporting: true` on the `SvelteKit` construct to deploy a same-origin `/_csp-report` endpoint. It accepts `report-uri` and `report-to` reports, drops browser extension noise, aggregates violations in DynamoDB (30 days TTL by default), emits CloudWatch metrics and creates a dashboard. The endpoint is guarded by `basicHttpAuthentication` when that is set, it limits writes per instance, and it records unknown directive names as `unknown` so callers cannot create metrics. Metrics carry a `Site` dimension (`siteName`). If you use the `CspReporting` construct on its own, call `addToDistribution`. Pass `strictCsp({ reportPath: "/_csp-report" })` to add the matching directives and `Reporting-Endpoints` header. See [CSP Reporting](./docs/how-to/csp-reporting.md).

### Report-only CSP for prerendered pages

The `<meta>` CSP of a prerendered page cannot report. Set the adapter option `csp.prerenderedReportOnly` (`directives`, `reportUri`, `reportTo`) to write `csp-report-only.json` with a base policy and the script and style hashes of each page, and set `cspReportOnly: true` (or `{ enabled, allowPrefixes }`) on the `SvelteKit` construct. A CloudFront Function on the viewer response then adds `Content-Security-Policy-Report-Only` from a CloudFront KeyValueStore that a custom resource fills on each deployment. Flip the `__flag` key with `aws cloudfront-keyvaluestore put-key` to switch the header off or on in 1 to 2 minutes, no deployment. Only `.html` URLs that reach S3 get the header, and the construct throws when `csp-report-only.json` is missing. See [Report-only CSP](./docs/how-to/csp-report-only.md) and [ADR 012](./docs/adr/012-csp-report-only-kvs.md).

## Observability (OpenTelemetry tracing)

SvelteKit 3 can emit [first-party OpenTelemetry spans](https://svelte.dev/blog/sveltekit-integrated-observability)
for the handle hook, `load` functions, form actions, and remote functions. This
adapter supports the full flow on Lambda, including the `src/instrumentation.server.ts`
file that SvelteKit guarantees to load before any application code.

A complete, runnable reference lives in
[`examples/observability`](./examples/observability).

### 1. Enable tracing

Turn on SvelteKit's server tracing in `vite.config.ts`:

```ts
import { sveltekit } from "@sveltejs/kit/vite";
// vite.config.ts
import adapter from "kit-on-lambda";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({
        // Keep the OpenTelemetry packages unbundled — see "Why external" below.
        external: ["@opentelemetry/*", "import-in-the-middle", "require-in-the-middle"],
      }),
      tracing: { server: true },
      paths: { relative: false },
    }),
  ],
});
```

### 2. Add `src/instrumentation.server.ts`

Start an OpenTelemetry SDK. The adapter ensures this file runs before any app
code, which is the ESM requirement for auto-instrumentation:

```ts
// src/instrumentation.server.ts
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { NodeSDK } from "@opentelemetry/sdk-node";

const sdk = new NodeSDK({
  serviceName: process.env.OTEL_SERVICE_NAME ?? "my-sveltekit-app",
  traceExporter: new OTLPTraceExporter(),
  instrumentations: [getNodeAutoInstrumentations()],
});

sdk.start();
```

A request now emits `sveltekit.handle.root` → `sveltekit.resolve` →
`sveltekit.load` (plus any spans from auto-instrumented libraries).

> [!IMPORTANT]
> Do **not** call `module.register("import-in-the-middle/hook.mjs", ...)` yourself,
> even though the SvelteKit blog post shows it. On Node 24+/26 that call emits
> `DEP0205 DeprecationWarning: module.register() is deprecated`, and registering
> `import-in-the-middle` manually can double-register the loader and break
> SvelteKit's dynamic route loading. The OpenTelemetry SDK registers
> `import-in-the-middle` for you, and a current `import-in-the-middle`
> (≥ 3.5, pulled in transitively by `@opentelemetry/instrumentation`) uses the
> synchronous, non-deprecated `module.registerHooks()` API on supported runtimes.
> Keeping the OTel packages up to date is all that's needed to stay DEP0205-free.

### Why `external` for the OpenTelemetry packages?

SvelteKit's own spans work even when everything is bundled: they go through the
bare-specifier `@opentelemetry/api` that the server bundle already shares, so the
SDK's global tracer provider sees them.

Third-party **auto-instrumentation** is different. `import-in-the-middle` can only
patch modules that are still real runtime `import`s — if the OTel packages are
inlined into the server bundle, there is nothing left to intercept. Listing them
in the adapter's `external` option keeps them as runtime imports. The adapter then:

- resolves each pattern (`@opentelemetry/*`, exact names, trailing-`*` prefixes)
  against the packages installed in your project's `node_modules`,
- pins the matched versions into `build/server/package.json`, and
- installs them into `build/server/node_modules` using your package manager, so
  they ship inside the Lambda bundle alongside the handler.

> The `@opentelemetry/*` glob matches **every** installed `@opentelemetry/...`
> package — with `getNodeAutoInstrumentations()` that is dozens of packages and a
> larger deployment artifact. For a leaner bundle, list only the specific
> instrumentations you need (e.g. `@opentelemetry/instrumentation-http`) instead
> of the glob.

### Collecting traces on Lambda

Point the exporter at a collector running next to your function. The common setup
is the [AWS Distro for OpenTelemetry (ADOT) Lambda layer](https://aws-otel.github.io/docs/getting-started/lambda),
which runs a collector at `http://localhost:4318` and forwards to X-Ray (or any
OTLP backend). Configure it with the standard environment variables on the
function (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_SERVICE_NAME`), e.g. via
`lambdaProps.environment` on the `SvelteKit` construct.

## Troubleshooting

### SvelteKit named form actions — `?/actionName` query parameter

AWS (both Function URL and API Gateway) does not allow unencoded `/` in query parameter values. SvelteKit's named form actions use `?/actionName` as the query string, which gets rejected or mangled.

**Workaround:** encode the action parameter in your forms and hooks so the slash is sent as `%2F`.

Tracked upstream: [sveltejs/kit#15610](https://github.com/sveltejs/kit/issues/15610)

### Missing styles/scripts on nested routes (assets 404)

If pages load correctly at `/` but lose all styling on nested routes like `/domains`, and
the network tab shows 404s for `/domains/_app/...`, SvelteKit is emitting **relative**
asset URLs (`./_app/...`). Because the app is served dynamically, the browser resolves
those against the current route depth.

**Fix:** set `paths.relative: false` (recommended) or `paths.assets` to your CloudFront
URL. See [Asset paths](#asset-paths--pathsrelative-vs-pathsassets).

## Thank you

This package has been inspired by various other libraries. Some code has been adapted from:

- [sveltekit-adapter-aws-base](https://github.com/Data-Only-Greater/sveltekit-adapter-aws-base)
- [nitro aws-lambda preset](https://github.com/nitrojs/nitro/tree/main/src/presets/aws-lambda)
