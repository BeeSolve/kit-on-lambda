---
"kit-on-lambda": minor
---

The `node` runtime now uses `Nodejs26Function` from `@beesolve/cdk-constructs` (Node.js 26, ARM64). `lambdaProps` accepts `Nodejs26FunctionProps` (use `logGroupProps` instead of `logGroup`), and the server bundle targets `node26`.
