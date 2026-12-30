---
"kit-on-lambda": minor
---

Add a switchable `Content-Security-Policy-Report-Only` header for prerendered pages. The adapter option `csp.prerenderedReportOnly` writes `csp-report-only.json` with the hashes of each page, and the `cspReportOnly` prop of the `SvelteKit` construct creates a CloudFront KeyValueStore, a custom resource that fills it, and a viewer-response CloudFront Function. Flip the `__flag` key to switch the header without a deployment.
