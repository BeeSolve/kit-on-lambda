---
"kit-on-lambda": patch
---

Fix the `headers` of `strictCsp()` for CloudFront. `customHeadersBehavior` no longer carries `Content-Security-Policy`, which CloudFront rejects as a custom header (the deploy failed), and is only set with `reportPath`. The policy in `securityHeadersBehavior` no longer overrides the `Content-Security-Policy` header of dynamic pages, so their nonce policy stays in force. `strictCsp()` now adds `frame-ancestors 'self'` to the SvelteKit policy so dynamic pages keep it.
