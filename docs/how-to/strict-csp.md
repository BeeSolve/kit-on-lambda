# How to: Serve a strict Content Security Policy

> Full working example: https://github.com/BeeSolve/kit-on-lambda/tree/main/examples/basic

SvelteKit can build a Content Security Policy (CSP) with no `unsafe-inline`. This
package adds a preset (`strictCsp()`), the response headers a `<meta>` policy cannot
carry, and a build-time check that fails the build when your HTML would break the policy.

## When to use this

- You want `script-src` and `style-src` without `unsafe-inline`
- You want `frame-ancestors` enforced on prerendered pages
- You want to find inline styles and handlers at build time, not in the browser console

## Steps

### 1. Pass the preset to SvelteKit

`csp` is an option of `sveltekit()` in `vite.config.ts`. `strictCsp()` returns the
value for it, plus `headers` for step 2.

```ts
import { sveltekit } from "@sveltejs/kit/vite";
import { strictCsp } from "kit-on-lambda/csp";
import { defineConfig } from "vite";

const adapter = (await import("kit-on-lambda")).default({ out: "build" });
const { csp } = strictCsp();

export default defineConfig(async () => ({
  plugins: [await sveltekit({ adapter, csp })],
}));
```

The policy uses mode `auto`: SvelteKit adds nonces to dynamic pages and hashes to
prerendered pages for the inline scripts and styles it generates. The defaults are
`script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`, `font-src 'self'`,
`connect-src 'self'`, `object-src 'none'`, `base-uri 'self'` and `form-action 'self'`.

Add sources per directive. Duplicates are removed.

```ts
strictCsp({ sources: { "script-src": ["https://analytics.example.com"] } });
```

`strictCsp()` throws when a source is `unsafe-inline`, `unsafe-eval`, `unsafe-hashes`
or `*`. Pass `allowUnsafe: true` to opt in.

### 2. Add the response header in CDK

SvelteKit renders the policy of prerendered pages as a `<meta http-equiv>` tag, and
browsers ignore `frame-ancestors`, `report-uri` and `sandbox` there. Serve those
directives as a header. `headers.value` holds `frame-ancestors 'self'`, `base-uri`,
`form-action` and `object-src`. It omits `script-src` and `style-src` on purpose:
the hashes live only in the `<meta>` tag, so a header with those directives would
block prerendered pages. Browsers enforce every policy they receive, so the header
and the `<meta>` tag add up.

```ts
import { ResponseHeadersPolicy } from "aws-cdk-lib/aws-cloudfront";
import { SvelteKit } from "kit-on-lambda/cdk";
import { strictCsp } from "kit-on-lambda/csp";

const { headers } = strictCsp();

new SvelteKit(this, "App", {
  buildDirectory: join(__dirname, "../build"),
  runtime: "node",
  responseHeadersPolicy: new ResponseHeadersPolicy(this, "Headers", {
    securityHeadersBehavior: headers.securityHeadersBehavior,
  }),
});
```

Use `headers.customHeadersBehavior` instead when you already set
`securityHeadersBehavior`. A response headers policy accepts at most 10 custom headers.

### 3. Build and read the verifier output

The adapters check the build output after `writeClient` and `writePrerendered`. The
check reads the `.html` files in `client/` and `prerendered/` and the SvelteKit app
and error templates (dynamic pages are built from them at request time).

| Rule                        | What it finds                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| `inline-style-attribute`    | `style="..."` on any element                                                                     |
| `inline-event-handler`      | `onclick="..."` and every other `on*` attribute                                                  |
| `javascript-url`            | `javascript:` in `href`, `src`, `action`, `formaction`, `xlink:href` or `data`                   |
| `inline-script-unprotected` | inline `<script>` with no `nonce` and no hash in the `<meta>` policy                             |
| `inline-style-unprotected`  | inline `<style>` with no `nonce` and no hash in the `<meta>` policy                              |
| `unsafe-csp-source`         | `unsafe-inline`, `unsafe-eval`, `unsafe-hashes`, `*`, `https:` or `http:` in the `<meta>` policy |

Each violation is listed as `file:line rule snippet`. `mode` decides what happens:

```ts
(await import("kit-on-lambda")).default({ csp: { mode: "warn" } });
```

- `"fail"` (default) stops the build with an error that lists every violation.
- `"warn"` logs the same list and continues.

The check runs only when `csp` is configured with at least one directive (`directives`
or `reportOnly`). Apps without a CSP are not checked, so upgrading does not break them.

## Common Pitfalls

- **Test with a production build.** `vite dev` adds `'unsafe-inline'` to style
  directives on purpose, so the dev server never shows these errors.
- **`style:` directives and `style="..."` need a class.** Svelte renders `style:color`
  as a `style="color: red;"` attribute in server-rendered HTML, which the verifier
  reports and the browser blocks. SvelteKit cannot hash style attributes. Use a class
  and an external stylesheet instead, as the examples do for the `display: contents`
  wrapper in `app.html`.
- **Keep CSS external.** `inlineStyleThreshold` defaults to `0`, which keeps
  stylesheets as files. Raising it inlines CSS into `<style>` elements, which
  SvelteKit then has to hash.
- **Inline code in `app.html` needs a nonce.** Write `<script nonce="%sveltekit.nonce%">`.
- **The verifier reads files, not responses.** It does not see markup that your
  `handle` hook or a server route adds at request time.

## See Also

- [Getting Started](./getting-started.md)
- [SvelteKit CSP configuration](https://svelte.dev/docs/kit/configuration#csp)
