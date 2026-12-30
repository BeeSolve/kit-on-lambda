# kit-on-lambda

## 2.6.0

### Minor Changes

- 941d2fb: Add a switchable `Content-Security-Policy-Report-Only` header for prerendered pages. The adapter option `csp.prerenderedReportOnly` writes `csp-report-only.json` with the hashes of each page, and the `cspReportOnly` prop of the `SvelteKit` construct creates a CloudFront KeyValueStore, a custom resource that fills it, and a viewer-response CloudFront Function. Flip the `__flag` key to switch the header without a deployment.

## 2.5.0

### Minor Changes

- db63142: Harden the CSP report endpoint and verifier. The `Directive` metric dimension accepts only standard CSP directive names (others become `unknown`), each instance caps writes per minute (`maxWritesPerMinute`), metrics and the dashboard carry a construct-controlled `Site` dimension (`siteName`), and `basicHttpAuthentication` now guards `/_csp-report`. The build-time CSP check defaults to `"warn"` when only `reportOnly` is configured, decodes numeric entities in `javascript:` URLs, flags `data:` in `script-src`, and ignores `<textarea>` content and `srcdoc` values. The streaming example builds with `bunx --bun vite build`.
- cb52e59: `strictCsp()` now sets `default-src 'self'`. Before, `frame-src`, `media-src`, `worker-src` and `manifest-src` were not set and allowed every source. They now fall back to your origin.

  **Check before upgrading:** if your app embeds an iframe, plays audio or video, starts a worker or loads a web manifest from another origin, add that origin to `sources`. Otherwise the browser blocks it. For example:

  ```ts
  strictCsp({ sources: { "frame-src": ["https://player.example.com"] } });
  ```

  Apps that only load these from their own origin need no change. The header policy (`headers.value`) is unchanged and still leaves out `default-src`, because the hashes of prerendered pages live only in the `<meta>` tag.

  New `frameAncestors` option, default `["self"]`, which keeps the previous behavior. Pass `["none"]` to forbid framing or list the parents that may embed the app. It sets `frame-ancestors` in both the SvelteKit policy and `headers.value`. An empty list, `none` combined with other sources, and `*` without `allowUnsafe` throw.

## 2.4.3

### Patch Changes

- 312f3e9: Fix the first deploy after upgrading to 2.4.2. CloudFormation deletes the previous asset `BucketDeployment` in the cleanup phase, and CDK's handler invalidates the distribution during that delete. The new upload no longer has that permission, so the delete failed with `AccessDenied` and was retried for several minutes. The asset deployment role can now invalidate the construct's own distribution again.

## 2.4.2

### Patch Changes

- bd45334: Fix missing client chunks during a deploy. The `SvelteKit` construct now uploads the client and prerendered files before it updates the handler, so new pages no longer reference files that are not in the bucket yet (CloudFront answered `403` and the app did not start). Files of the previous build are kept until the next deploy, so tabs opened before a deploy keep loading their chunks, and older files are deleted after the handler and the distribution are updated. Uses `StagedBucketDeployment` from `@beesolve/cdk-constructs`, which is upgraded to `^3.1.0`.

## 2.4.1

### Patch Changes

- d8ea4ab: Fix handlers crashing at init with "ORIGIN_TOKEN must be set to a non-empty value" behind a custom `toDefaultOrigin` such as an HTTP API Gateway, when the app resolves `@beesolve/lambda-function-url-protection` 2.x. The construct now sets `KIT_ON_LAMBDA_CUSTOM_ORIGIN=true` on the handler when `toDefaultOrigin` is provided. The handlers enforce the origin token when `ORIGIN_TOKEN` is set, pass requests through when it is unset and the marker is set, and still throw at init when both are unset. The dependency on `@beesolve/lambda-function-url-protection` is now `^2.0.0`.

## 2.4.0

### Minor Changes

- 7c09321: Add an opt-in CSP report endpoint. The `cspReporting` option of the `SvelteKit` construct (and the new `CspReporting` construct) adds a same-origin `/_csp-report` behavior that accepts `report-uri` and `report-to` reports, aggregates them in DynamoDB with a TTL, emits CloudWatch metrics and creates a dashboard. `strictCsp({ reportPath })` adds the matching `report-uri`, `report-to` and `Reporting-Endpoints` header.

### Patch Changes

- 4f118a0: Fix the `headers` of `strictCsp()` for CloudFront. `customHeadersBehavior` no longer carries `Content-Security-Policy`, which CloudFront rejects as a custom header (the deploy failed), and is only set with `reportPath`. The policy in `securityHeadersBehavior` no longer overrides the `Content-Security-Policy` header of dynamic pages, so their nonce policy stays in force. `strictCsp()` now adds `frame-ancestors 'self'` to the SvelteKit policy so dynamic pages keep it.

## 2.3.2

### Patch Changes

- 1e28834: Bump `@beesolve/lambda-bun-runtime` to `^4.10500.1`.

## 2.3.1

### Patch Changes

- 793ba45: Bump `@beesolve/lambda-bun-runtime` to `^4.10500.0`. The `bun` runtime now runs on Bun 1.5.0.

## 2.3.0

### Minor Changes

- dbab41f: Add `kit-on-lambda/csp` with `strictCsp()`, a strict Content Security Policy preset for SvelteKit plus the header-only directives for a CloudFront response headers policy. Both adapters now check the build output and the app templates for CSP violations (inline `style` attributes, `on*` handlers, `javascript:` URLs, inline code without nonce or hash, unsafe or wildcard sources) when `csp` is configured. The new adapter option `csp.mode` is `"fail"` by default and can be set to `"warn"`. Apps without a `csp` config are not affected.

## 2.2.1

### Patch Changes

- 723182b: Document the `ORIGIN` environment variable that the handler needs with `@beesolve/lambda-fetch-api` 2.2.0 and later. Without it, SvelteKit's CSRF check rejects `POST` requests behind CloudFront.

## 2.2.0

### Minor Changes

- c97d8da: Add the `responseHeadersPolicy` prop to the CDK `SvelteKit` construct. It attaches one CloudFront response headers policy to the default behavior and to every static asset behavior.

## 2.1.0

### Minor Changes

- 395e11b: The `node` runtime now uses `Nodejs26Function` from `@beesolve/cdk-constructs` (Node.js 26, ARM64). `lambdaProps` accepts `Nodejs26FunctionProps` (use `logGroupProps` instead of `logGroup`), and the server bundle targets `node26`.

## 2.0.1

### Patch Changes

- 45a2fe4: Answer keep-active pings in the streaming handlers. `stream.ts` for both the Node.js and Bun runtimes now wraps the handler with `keptActiveStreaming`, so the `$$keepActivePing$$` event no longer reaches `asResponseStreamHandler`, where it failed as a malformed HTTP event and raised Lambda `Errors` with async retries. Upgrade `@beesolve/lambda-keep-active` to `^2.2.0`.

## 2.0.0

### Major Changes

- b9f135f: Run the Bun runtime on the Lambda customer-managed runtime (CMR) and support response streaming with Bun.

  - Upgrade `@beesolve/lambda-bun-runtime` to v4. The `SvelteKit` construct with `runtime: "bun"` now creates a `BunFunction` on the Bun CMR and no longer creates a `BunLambdaLayer`.
  - Bun deployments with `InvokeMode.RESPONSE_STREAM` (the default) now stream responses via `asResponseStreamHandler`, protected by the Function URL origin token like the Node.js handler. Responses larger than 6 MB work.

  Breaking changes:

  - Peer dependency `aws-cdk-lib` raised to `^2.278.0` and `@sveltejs/kit` to `^3.4.1`.
  - `lambdaProps` for `runtime: "bun"` no longer accepts `bunLayer`.
  - The Bun runtime is published in `eu-north-1`, `eu-central-1`, `eu-west-1`, `us-east-1` and `us-west-2`, and the stack needs a concrete region. In other regions publish your own runtime and set `lambdaProps.bunRuntime: { runtimeArn, runtimeAlias }`.
  - On the next deploy, existing Bun functions move from a layer on `provided.al2023` to the CMR, and Bun stacks using the default invoke mode switch from buffered to streamed responses.

## 1.1.2

### Patch Changes

- c6495df: Upgrade dependencies.

## 1.1.1

### Patch Changes

- f74a08c: Bump @sveltejs/kit, @types/node, oxfmt (version-update:semver-minor)
- 16de5ab: Bump @beesolve/lambda-function-url-protection to ^0.2.0, whose origin-token enforcement is now opt-in by the `ORIGIN_TOKEN` environment variable. This fixes the API Gateway origin configuration, where the handler is deployed without `ORIGIN_TOKEN` and must pass requests through rather than reject them with a 403.

## 1.1.0

### Minor Changes

- 053e65a: Enforce the origin token at runtime. The default Function URL origin now routes through
  `@beesolve/lambda-function-url-protection` (`protectedFunctionUrlOrigin`), and all four handlers
  are guarded: the fetch handlers (`files/node/stream.ts`, `files/bun/handler.ts`,
  `files/bun/stream.ts`) with `protectFetch`, and the Node buffered handler
  (`files/node/handler.ts`) with `protectHandler`. Keep-active stays outermost so warmer pings
  short-circuit before the token check. Requests that reach the Function URL without the
  `x-origin-token` header that CloudFront injects are now rejected with a 403.

## 1.0.1

### Patch Changes

- d5021ca: Publish agent-readable documentation inside the package tarball.

  The package now ships a `DOCS.md` index at its root and how-to guides under
  `docs/how-to/`, so AI agents can read usage directly from `node_modules`. The `files`
  allowlist was extended to include `DOCS.md` and `docs/how-to`; ADRs and the IAM policy
  sample remain unpublished. No runtime code changed.

## 1.0.0

### Major Changes

- 04a9c8e: First stable release. Targets SvelteKit 3 and adds first-class OpenTelemetry observability support.

  **SvelteKit 3**

  - Requires `@sveltejs/kit@^3.0.0`. SvelteKit 2 is no longer supported.

  **Observability (OpenTelemetry)**

  - Fully support SvelteKit 3's integrated observability on Lambda. When `tracing.server` is enabled and a `src/instrumentation.server.ts` file is present, the adapter emits the instrumentation entry, generates the environment initializer, and wires `builder.instrument(...)` so the instrumentation is guaranteed to load before application code on both the buffered and streaming handlers. First-party `sveltekit.handle.*`, `sveltekit.resolve`, and `sveltekit.load` spans flow through to your OpenTelemetry SDK.
  - Add an `external` build option to both the esbuild (`kit-on-lambda`) and Bun (`kit-on-lambda/bun`) adapters. Listed packages (literal names or trailing-`*` prefixes such as `@opentelemetry/*`) are left unbundled, pinned into `build/server/package.json`, and installed into `build/server/node_modules` so they ship with the handler. This is required for `import-in-the-middle`-based auto-instrumentation, which can only patch modules that remain real runtime `import`s.
  - Document the full setup in the README and add a runnable `examples/observability` reference app. Notably: do **not** call `module.register("import-in-the-middle/hook.mjs", ...)` yourself - the OpenTelemetry SDK registers `import-in-the-middle` for you, and a current `import-in-the-middle` uses the non-deprecated `module.registerHooks()` API, avoiding the Node `DEP0205` deprecation warning.

  **Notes**

  - `@beesolve/lambda-fetch-api` no longer needs `ssr.external` in your Vite config. The adapter builds the Lambda handler and SvelteKit's SSR server as a single bundle, so the package is deduplicated into one module instance and its `AsyncLocalStorage` store is shared automatically.

### Minor Changes

- e1001b4: Migrate the adapter to SvelteKit 3 (beta). This release targets SvelteKit 3 only and drops SvelteKit 2 support.

  - Bump the `@sveltejs/kit` peer dependency to `^3.0.0`.
  - Replace the removed `builder.generateManifest` + `"SERVER"`/`"MANIFEST"` string-substitution flow with `builder.generateServerInstance(...)`. The emitted server module exports a `server` object (from `create_server`), so the node and bun handler/stream entries now `import { server } from "SERVER"` and call `server.init(...)` / `server.respond(...)` directly instead of constructing the deprecated `Server` class.
  - Read `paths.base` from the flattened `builder.config.paths.base` (`builder.config.kit` was removed).
  - Replace the deprecated `builder.mkdirp` / `builder.rimraf` with `node:fs`.
  - Update server instrumentation to the new flow: call `builder.createInstrumentationInitializer(...)`, include the initializer in the bundle, then pass its path to `builder.instrument(...)`.

### Patch Changes

- 7fcc0ae: Fix CloudFront routing and prerendered asset deployment.

  - `computeRoutes` no longer emits a greedy one-segment wildcard (e.g. `_app/*`).
    SvelteKit serves dynamic endpoints under `_app/` too - notably remote
    functions at `_app/remote/*` - and the broad `_app/*` S3 route shadowed them,
    sending those dynamic requests to the asset bucket (404/403) instead of the
    Lambda default behaviour. Routes nested two or more levels deep now collapse
    to a two-segment wildcard (`_app/immutable/*`) and one-level files stay exact
    (`_app/version.json`), so dynamic `_app/*` paths fall through to the Lambda.
  - The S3 `BucketDeployment` now also uploads the `prerendered/` build output
    (guarded so synth does not fail when no route is prerendered). Prerendered
    routes were already registered from `routes.json` but their files were never
    uploaded, so prerendered pages 404'd.

## 0.9.0-beta.1

### Patch Changes

- Fix CloudFront routing and prerendered asset deployment.

  - `computeRoutes` no longer emits a greedy one-segment wildcard (e.g. `_app/*`).
    SvelteKit serves dynamic endpoints under `_app/` too - notably remote
    functions at `_app/remote/*` - and the broad `_app/*` S3 route shadowed them,
    sending those dynamic requests to the asset bucket (404/403) instead of the
    Lambda default behaviour. Routes nested two or more levels deep now collapse
    to a two-segment wildcard (`_app/immutable/*`) and one-level files stay exact
    (`_app/version.json`), so dynamic `_app/*` paths fall through to the Lambda.
  - The S3 `BucketDeployment` now also uploads the `prerendered/` build output
    (guarded so synth does not fail when no route is prerendered). Prerendered
    routes were already registered from `routes.json` but their files were never
    uploaded, so prerendered pages 404'd.

## 0.9.0-beta.0

### Minor Changes

- e1001b4: Migrate the adapter to SvelteKit 3 (beta). This release targets SvelteKit 3 only and drops SvelteKit 2 support.

  - Bump the `@sveltejs/kit` peer dependency to `^3.0.0`.
  - Replace the removed `builder.generateManifest` + `"SERVER"`/`"MANIFEST"` string-substitution flow with `builder.generateServerInstance(...)`. The emitted server module exports a `server` object (from `create_server`), so the node and bun handler/stream entries now `import { server } from "SERVER"` and call `server.init(...)` / `server.respond(...)` directly instead of constructing the deprecated `Server` class.
  - Read `paths.base` from the flattened `builder.config.paths.base` (`builder.config.kit` was removed).
  - Replace the deprecated `builder.mkdirp` / `builder.rimraf` with `node:fs`.
  - Update server instrumentation to the new flow: call `builder.createInstrumentationInitializer(...)`, include the initializer in the bundle, then pass its path to `builder.instrument(...)`.

## 0.8.4

### Patch Changes

- 4e6bf50: Bump @beesolve/lambda-bun-runtime, @beesolve/lambda-fetch-api, @beesolve/lambda-keep-active (version-update:semver-minor)
- 1f3abda: Bump @beesolve/lint-config, @changesets/cli, @sveltejs/vite-plugin-svelte, @types/bun, @types/node, oxfmt, oxlint, oxlint-tsgolint (version-update:semver-minor)

## 0.8.3

### Patch Changes

- 77df48f: Short-circuit keep-active pings in the shipped Lambda handlers so they no longer trigger a spurious SvelteKit render.

  The `SvelteKit` construct already tags its handler for warming via `LambdaKeepActive`, but the node and bun handler templates passed the keep-active ping event straight into `awsRequest`/`server.respond`, rendering a garbage request on every warm invocation.

  - Wrap the node handler with `keptActive` at the event level.
  - Wrap the bun handler with `keptActive` around `asHttpV2Handler`, since the ping arrives as a raw Lambda event rather than as an HTTP request.
  - Add handler tests asserting a keep-active ping short-circuits without calling `server.respond`.

## 0.8.2

### Patch Changes

- 895d32d: Document `paths.relative: false` as the recommended way to configure asset paths, so the CloudFront distribution URL is no longer required at build time.

  The `SvelteKit` construct already routes root-absolute asset paths (`/_app/*`, top-level static files) to S3 via per-directory CloudFront behaviors, so emitting root-absolute URLs is sufficient and avoids the first-deploy chicken-and-egg problem of needing the distribution URL before it exists.

  - Add an "Asset paths - `paths.relative` vs `paths.assets`" section explaining both approaches and their trade-offs.
  - Present `paths.assets` (absolute CloudFront URL) as an optional alternative for cross-origin/separate-domain asset serving, rather than a requirement.
  - Update the Option 1/2/3 `svelte.config.js` examples to use `paths: { relative: false }`.
  - Add a troubleshooting entry for missing styles/scripts on nested routes (assets 404).

## 0.8.1

### Patch Changes

- 3038bec: Upgrade `@beesolve/lint-config` to 0.3.0 and add the newly-required `oxlint-tsgolint` peer dependency, which enables type-aware linting.

  Resolve the findings the stricter rules surface in the shipped handler/stream templates and tests:

  - Replace `process.env as Record<string, string>` casts with a `definedEnv()` helper that filters out undefined values.
  - Use `HttpMethod.ANY` instead of `"ANY" as never` in the CDK tests.
  - Drop redundant result-type assertions on the single-arm Bun handler result, and narrow the Node handler's `v1 | v2` result union via small typed helpers.
  - Prefix intentional fire-and-forget calls (`mock.module`, `server.stop`) with `void` to satisfy `no-floating-promises`.

## 0.8.0

### Minor Changes

- 17d9687: Upgrade toolchain dependencies: TypeScript 6 → 7, `@changesets/cli` 2 → 3, and bump AWS CDK, esbuild, oxlint/oxfmt, and `@beesolve/*` runtime packages.

  TypeScript 7 is the native compiler previously distributed as `@typescript/native-preview` (binary `tsgo`); it now ships as `tsc`. The build's declaration step (`build.ts`) was updated from `tsgo` to `tsc` accordingly, and `@typescript/native-preview` is no longer needed. The release workflow was also updated for Changesets CLI v3 (`changeset tag` → `changeset git-tag`, `version` → `version-script` action input).

### Patch Changes

- a8dc8e9: Align `aws-cdk-lib` and `constructs` version ranges in the `overrides` block with the bumped `peerDependencies` (both to the 2.268 / 10.8 line). Previously the stale override ranges conflicted with the direct dependency, causing `npm publish` to fail with `EOVERRIDE`.

## 0.7.0

### Minor Changes

- 4b8c1ef: Serve static assets from a REST S3 origin with Origin Access Control (OAC) instead of an S3 website origin.

  The website endpoint returned an HTML error/index document for missing objects, so a missing hashed asset (e.g. during a version skew or partial upload) came back as `text/html`. Browsers then tried to parse that HTML as an ES module and threw "Importing a module script failed", producing silent styling breakage instead of a clear error. A REST S3 origin via OAC returns real HTTP status codes and the object's stored Content-Type, so a missing asset 404s cleanly and never poisons module imports. The assets bucket is now fully private (all public access blocked, no public bucket policy, no website configuration); CloudFront signs origin requests via OAC.

  This changes the provisioned infrastructure: on redeploy the assets bucket loses its website configuration and public-read policy, and a CloudFront Origin Access Control resource plus an OAC-scoped bucket policy are added. No API changes.

### Patch Changes

- a2b4375: Bump @beesolve/lambda-fetch-api to ^2.0.0, remove unused @beesolve/auth-service dependency, add overrides to deduplicate aws-cdk-lib
- e613e8f: Document local development in the README: `vite dev` runs the app as a normal
  SvelteKit project (no Lambda), how to load env vars with `bun --env-file`, and that
  `getAwsEvent()` / `getAwsContext()` throw outside a real invocation - with a
  `import.meta.env.DEV` guard pattern for local fallbacks.

## 0.6.0

### Minor Changes

- Unify CDK constructs into a single `SvelteKit` class with a `toDefaultOrigin` prop. The previous `SvelteKitFunctionUrl` and `SvelteKitHttpApi` exports are removed. To use HTTP API Gateway as the CloudFront origin, pass a `toDefaultOrigin` factory function instead.

## 0.5.1

### Patch Changes

- SvelteKitHttpApi: httpApi is now required, authorizer prop removed. The construct exposes integration for consumers to wire up routes externally. This enables patterns where auth services keep their authorizer private.

## 0.5.0

### Minor Changes

- Add SvelteKitHttpApi construct for deploying SvelteKit behind HTTP API Gateway with Lambda authorizer support. Existing SvelteKitFunctionUrl (aliased as SvelteKit) remains unchanged.

## 0.4.1

### Patch Changes

- 39f28e9: Replace bun-dts with tsgo for declaration generation, add oxlint/oxfmt tooling via @beesolve/lint-config, fix CJS interop in CDK dist output

## 0.4.0

### Minor Changes

- 8eae50d: update lambda-keep-active

## 0.3.0

### Minor Changes

- 7126cf7: Fix `getAwsEvent()` returning 500, fix Bun runtime responses, and remove `kit-on-lambda/runtime`.

  **Bug fixes:**

  - `getAwsEvent()` / `getAwsContext()` now work correctly in all three deployment configs. The root cause was `@beesolve/lambda-fetch-api` being bundled twice (once into the adapter handler, once into the SvelteKit server bundle via the old `runtime.ts` re-export), producing two separate `AsyncLocalStorage` instances. Making `@beesolve/lambda-fetch-api` external in the adapter build ensures a single shared chunk and a single storage instance.
  - Config 3 (bun bundler + Bun runtime): fixed `application/octet-stream` responses, wrong API response shapes, and 404 returning 200. The CDK stack was configured with `InvokeMode.RESPONSE_STREAM` while the Bun handler uses a buffered `asHttpV2Handler` - changed to `InvokeMode.BUFFERED`.

  **Breaking change:**

  `kit-on-lambda/runtime` is removed. Import AWS helpers directly from `@beesolve/lambda-fetch-api` instead:

  ```diff
  -import { getAwsEvent } from 'kit-on-lambda/runtime'
  +import { getAwsEvent } from '@beesolve/lambda-fetch-api'
  ```

  Install the package if you haven't already:

  ```bash
  npm i @beesolve/lambda-fetch-api
  # or
  bun i @beesolve/lambda-fetch-api
  ```

### Patch Changes

- 796eb61: Fix CI: switch examples to name-based `bun link` so Vite and CDK can resolve the package.

## 0.2.0

### Minor Changes

- Upgrade to `@beesolve/lambda-fetch-api` v1 and `@beesolve/lambda-bun-runtime` v2. Adds response streaming support for the Bun runtime with a new `invokeMode` CDK prop, extracts shared route logic into `util.ts`, and ships a full test suite covering Node.js and Bun handlers, streaming, and runtime helpers.
