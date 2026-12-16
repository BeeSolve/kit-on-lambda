---
"kit-on-lambda": minor
---

Add the `responseHeadersPolicy` prop to the CDK `SvelteKit` construct. It attaches one CloudFront response headers policy to the default behavior and to every static asset behavior.

The README now documents the `ORIGIN` environment variable that the handler needs with `@beesolve/lambda-fetch-api` 2.2.0 and later.
