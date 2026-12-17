# ADR 008: Strict CSP as an add-on to `kit.csp`, with a build-time verifier

## Status

Accepted

## Context

SvelteKit builds a Content Security Policy from the `csp` option. In mode `auto` it
adds nonces to dynamically rendered pages and hashes to prerendered pages, so inline
scripts and `<style>` elements need no `unsafe-inline`. Three gaps remain for apps on
this adapter:

- SvelteKit cannot hash `style="..."` attributes. They need `'unsafe-inline'` or
  `'unsafe-hashes'` in `style-src-attr`, or they must go.
- Prerendered pages get only the enforcing policy, as a `<meta http-equiv>` tag. Browsers
  ignore `frame-ancestors`, `report-uri` and `sandbox` in a `<meta>` policy.
- Violations show up only in the browser console, after deploy. `vite dev` hides them
  because it adds `'unsafe-inline'` to style directives.

## Decision

1. **Add to `kit.csp`, do not rewrite HTML.** `kit-on-lambda/csp` exports `strictCsp()`,
   which returns a value for SvelteKit's `csp` option plus header values. The adapter does
   not post-process HTML to inject hashes or nonces, because SvelteKit already does it
   at render time and a second implementation could drift from it.
2. **Header-only directives go in a CloudFront response headers policy.** `strictCsp()`
   returns `frame-ancestors`, `base-uri`, `form-action` and `object-src` as a header value
   and as CDK-compatible objects. It has no CDK import, so `vite.config.ts` can use it.
   The header leaves out `default-src`, `script-src` and `style-src`: the hashes exist only
   in the `<meta>` tag, so a header with those directives would block prerendered pages.
3. **Multiple policies are all enforced.** A page with a header policy and a `<meta>`
   policy must satisfy both. This is why the two can be split safely.
4. **A verifier runs in both adapters.** `verifyCsp()` reads the `.html` files in `client/`
   and `prerendered/` and the app and error templates, and reports inline `style`
   attributes, `on*` handlers, `javascript:` URLs, inline code without nonce or hash, and
   unsafe or wildcard sources in the `<meta>` policy. The option `csp.mode` is `"fail"` or
   `"warn"` and defaults to `"fail"`.
5. **The verifier runs only when `csp` is configured.** Failing by default for every app
   would break existing builds on upgrade, and an app without a CSP has nothing to verify.
   When it runs, fail is the default so a regression cannot ship unnoticed.

## Consequences

- Apps that opt into a CSP get build failures for inline styles and handlers, with file,
  line and snippet. They can set `mode: "warn"` while they migrate.
- Svelte renders `style:` directives as `style` attributes in server HTML, so the
  verifier flags them. The workaround is a class and an external stylesheet.
- The verifier scans files, not responses. Markup added by `handle` hooks or server
  routes at request time is not covered.
- The checks use a small regex tokenizer instead of an HTML parser, to avoid a new runtime
  dependency. Unusual markup can produce a false negative.
- A response headers policy allows 10 custom headers, so the CSP header uses one of them.
