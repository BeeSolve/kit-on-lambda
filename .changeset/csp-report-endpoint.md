---
"kit-on-lambda": minor
---

Add an opt-in CSP report endpoint. The `cspReporting` option of the `SvelteKit` construct (and the new `CspReporting` construct) adds a same-origin `/_csp-report` behavior that accepts `report-uri` and `report-to` reports, aggregates them in DynamoDB with a TTL, emits CloudWatch metrics and creates a dashboard. `strictCsp({ reportPath })` adds the matching `report-uri`, `report-to` and `Reporting-Endpoints` header.
