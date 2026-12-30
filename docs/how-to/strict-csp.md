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
`default-src 'self'`, `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:`,
`font-src 'self'`, `connect-src 'self'`, `object-src 'none'`, `base-uri 'self'`,
`form-action 'self'` and `frame-ancestors 'self'`. `default-src` covers the fetch
directives without a default of their own (`frame-src`, `media-src`, `worker-src`,
`manifest-src`), so frames, media, workers and the web manifest load from your origin only
until you add sources for them.

Add sources per directive. Duplicates are removed.

```ts
strictCsp({ sources: { "script-src": ["https://analytics.example.com"] } });
```

`strictCsp()` throws when a source is `unsafe-inline`, `unsafe-eval`, `unsafe-hashes`
or `*`. Pass `allowUnsafe: true` to opt in.

`frameAncestors` decides who may embed the app in a frame. It defaults to `["self"]`.
Pass `["none"]` to forbid every frame, or list the parents that may embed it. The value
goes into both the SvelteKit policy and `headers.value`.

```ts
strictCsp({ frameAncestors: ["none"] });
strictCsp({ frameAncestors: ["self", "https://parent.example.com"] });
```

### 2. Add the response header in CDK

SvelteKit renders the policy of prerendered pages as a `<meta http-equiv>` tag, and
browsers ignore `frame-ancestors`, `report-uri` and `sandbox` there. Serve those
directives as a header. `headers.value` holds `frame-ancestors`, `base-uri`,
`form-action` and `object-src`. It omits `default-src`, `script-src` and `style-src` on purpose:
the hashes live only in the `<meta>` tag, so a header with those directives would
block prerendered pages. Browsers enforce every policy they receive, so the header
and the `<meta>` tag add up. The policy does not override a `Content-Security-Policy`
header from the origin: dynamic pages keep the nonce policy SvelteKit sends (it includes
`frame-ancestors`), and CloudFront adds this header to static files and
prerendered pages, which have none.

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

CloudFront rejects `Content-Security-Policy` as a custom header, so the policy always
goes through `securityHeadersBehavior`. `headers.customHeadersBehavior` is only set when
you pass `reportPath` (see [CSP reporting](./csp-reporting.md)).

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

- `"fail"` stops the build with an error that lists every violation. It is the default when `directives` is set.
- `"warn"` logs the same list and continues. It is the default when only `reportOnly` is set, so trialling a report-only policy does not break the build.

An explicit `csp.mode` always wins over these defaults.

The check runs only when `csp` is configured with at least one directive (`directives`
or `reportOnly`). Apps without a CSP are not checked, so upgrading does not break them.

### 4. Replace the `display: contents` wrapper in `app.html`

The default template that `sv create` generates (`src/app.html` in the minimal template) wraps the page in an element with an inline style:

```html
<div style="display: contents">%sveltekit.body%</div>
```

Strict CSP blocks `style="..."` attributes and SvelteKit cannot hash them, so a
project created from the default template fails the build until you convert the
wrapper to a class.

1. Replace the attribute with a class in `src/app.html`.

   ```html
   <body data-sveltekit-preload-data="hover">
     <div class="contents">%sveltekit.body%</div>
   </body>
   ```

2. Put the rule in `src/app.css`.

   ```css
   .contents {
     display: contents;
   }
   ```

3. Load it as an external stylesheet from `src/routes/+layout.svelte`.

   ```svelte
   <script lang="ts">
     import "../app.css";

     let { children } = $props();
   </script>

   {@render children()}
   ```

   Keep `inlineStyleThreshold` at its default of `0`. Vite then emits the CSS as a
   file that `style-src 'self'` allows. A higher value inlines it into a `<style>`
   element, which SvelteKit has to hash.

Keep the wrapper element and move only the style. There are two reasons:

- SvelteKit hydrates into the parent element of its inline bootstrap script
  (`document.currentScript.parentElement`), and that parent must be this `<div>`. If you
  remove it, the app hydrates into `<body>`.
- The SvelteKit project structure docs say `%sveltekit.body%` "should live inside a
  `<div>` or other element, rather than directly inside `<body>`, to prevent bugs
  caused by browser extensions injecting elements that are then destroyed by the
  hydration process. SvelteKit will warn you in development if this is not the case."

Without `display: contents` the wrapper is a normal block box. Layouts that make
`<body>` a flex or grid container then see one child (the wrapper) instead of your
page elements. The class restores the original behavior, so check this only if you
rename or drop the rule.

If you forget the conversion, the build fails with:

```text
Found 1 Content Security Policy violation(s) in the build output:
  src/app.html:10 inline-style-attribute <div style="display: contents">
Fix them, or set csp.mode to "warn" in the adapter options.
```

## Common Pitfalls

- **Third-party frames, media, workers and manifests are blocked until you list them.**
  `default-src 'self'` covers `frame-src`, `media-src`, `worker-src` and `manifest-src`.
  An embedded video player, audio from a CDN or a worker script from another origin needs
  its origin in `sources`, for example `{ "frame-src": ["https://player.example.com"] }`.
  The browser console names the blocked URL and directive.
- **Test with a production build.** `vite dev` adds `'unsafe-inline'` to style
  directives on purpose, so the dev server never shows these errors.
- **`style:` directives and `style="..."` need a class.** Svelte renders `style:color`
  as a `style="color: red;"` attribute in server-rendered HTML, which the verifier
  reports and the browser blocks. SvelteKit cannot hash style attributes. Use a class
  and an external stylesheet instead, as the examples do for the `display: contents`
  wrapper in `app.html` (see [step 4](#4-replace-the-display-contents-wrapper-in-apphtml)).
- **Keep CSS external.** `inlineStyleThreshold` defaults to `0`, which keeps
  stylesheets as files. Raising it inlines CSS into `<style>` elements, which
  SvelteKit then has to hash.
- **Inline code in `app.html` needs a nonce.** Write `<script nonce="%sveltekit.nonce%">`.
- **The verifier reads files, not responses.** It does not see markup that your
  `handle` hook or a server route adds at request time.

## See Also

- [Getting Started](./getting-started.md)
- [CSP Reporting](./csp-reporting.md)
- [Report-only CSP](./csp-report-only.md)
- [SvelteKit CSP configuration](https://svelte.dev/docs/kit/configuration#csp)
