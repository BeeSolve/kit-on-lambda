import { cp, rm, writeFile } from "node:fs/promises";

import { build } from "bun";

const outdir = "dist";

console.time("remove outdir");
await rm(outdir, { recursive: true, force: true });
console.timeEnd("remove outdir");

console.time("build");
await Promise.all([
  build({
    entrypoints: ["bun.ts", "esb.ts", "csp.ts"],
    external: ["esbuild", "@beesolve/lambda-fetch-api"],
    target: "node",
    minify: false,
    sourcemap: "linked",
    outdir,
  }),
  cp("files", `${outdir}/files`, {
    recursive: true,
    filter: (source) => !source.endsWith(".test.ts"),
  }),
  build({
    entrypoints: ["cdk.ts"],
    external: [
      "aws-cdk",
      "aws-cdk-lib",
      "constructs",
      "esbuild",
      "@beesolve/cdk-constructs",
      "@beesolve/lambda-bun-runtime",
      "@beesolve/lambda-function-url-protection",
      "@beesolve/lambda-keep-active",
    ],
    target: "node",
    minify: false,
    sourcemap: "linked",
    outdir,
  }),
]);
console.timeEnd("build");

// The CSP report function ships prebuilt because the AWS SDK it uses is provided by the Lambda
// runtime, not installed in the consumer project.
console.time("csp report handler");
await build({
  entrypoints: ["files/csp-report/handler.ts"],
  external: ["@aws-sdk/*"],
  target: "node",
  format: "esm",
  minify: false,
  sourcemap: "none",
  outdir: `${outdir}/files/csp-report`,
});
await writeFile(`${outdir}/files/csp-report/package.json`, '{"type":"module"}\n');
console.timeEnd("csp report handler");

// The sync custom resource of `cspReportOnly` bundles the KeyValueStore client and SigV4a, which
// the Lambda runtime SDK lacks. Only the S3 client comes from the runtime.
console.time("csp report only sync");
await build({
  entrypoints: ["files/csp-report-only/sync.ts"],
  external: ["@aws-sdk/client-s3"],
  target: "node",
  format: "esm",
  minify: false,
  sourcemap: "none",
  outdir: `${outdir}/files/csp-report-only`,
});
await writeFile(`${outdir}/files/csp-report-only/package.json`, '{"type":"module"}\n');
console.timeEnd("csp report only sync");

console.time("declarations");
const tsc = Bun.spawn(["tsc", "--project", "tsconfig.declarations.json"], {
  stdout: "inherit",
  stderr: "inherit",
});
const exitCode = await tsc.exited;
console.timeEnd("declarations");

if (exitCode !== 0) {
  process.exit(exitCode);
}
