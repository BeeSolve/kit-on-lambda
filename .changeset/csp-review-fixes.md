---
"kit-on-lambda": minor
---

Harden the CSP report endpoint and verifier. The `Directive` metric dimension accepts only standard CSP directive names (others become `unknown`), each instance caps writes per minute (`maxWritesPerMinute`), metrics and the dashboard carry a construct-controlled `Site` dimension (`siteName`), and `basicHttpAuthentication` now guards `/_csp-report`. The build-time CSP check defaults to `"warn"` when only `reportOnly` is configured, decodes numeric entities in `javascript:` URLs, flags `data:` in `script-src`, and ignores `<textarea>` content and `srcdoc` values. The streaming example builds with `bunx --bun vite build`.
