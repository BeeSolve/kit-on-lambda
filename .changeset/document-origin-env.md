---
"kit-on-lambda": patch
---

Document the `ORIGIN` environment variable that the handler needs with `@beesolve/lambda-fetch-api` 2.2.0 and later. Without it, SvelteKit's CSRF check rejects `POST` requests behind CloudFront.
