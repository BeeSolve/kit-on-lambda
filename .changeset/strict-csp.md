---
"kit-on-lambda": minor
---

Add `kit-on-lambda/csp` with `strictCsp()`, a strict Content Security Policy preset for SvelteKit plus the header-only directives for a CloudFront response headers policy. Both adapters now check the build output and the app templates for CSP violations (inline `style` attributes, `on*` handlers, `javascript:` URLs, inline code without nonce or hash, unsafe or wildcard sources) when `csp` is configured. The new adapter option `csp.mode` is `"fail"` by default and can be set to `"warn"`. Apps without a `csp` config are not affected.
