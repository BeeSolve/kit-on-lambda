---
"kit-on-lambda": patch
---

Fix handlers crashing at init with "ORIGIN_TOKEN must be set to a non-empty value" behind a custom `toDefaultOrigin` such as an HTTP API Gateway, when the app resolves `@beesolve/lambda-function-url-protection` 2.x. The construct now sets `KIT_ON_LAMBDA_CUSTOM_ORIGIN=true` on the handler when `toDefaultOrigin` is provided. The handlers enforce the origin token when `ORIGIN_TOKEN` is set, pass requests through when it is unset and the marker is set, and still throw at init when both are unset. The dependency on `@beesolve/lambda-function-url-protection` is now `^2.0.0`.
