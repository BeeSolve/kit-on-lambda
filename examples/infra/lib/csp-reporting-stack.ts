import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Nodejs26Function } from "@beesolve/cdk-constructs";
import { CfnOutput, Stack, type StackProps } from "aws-cdk-lib";
import { type App, Duration } from "aws-cdk-lib";
import { ResponseHeadersPolicy } from "aws-cdk-lib/aws-cloudfront";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { InvokeMode } from "aws-cdk-lib/aws-lambda";
import { cspReportPath, SvelteKit } from "kit-on-lambda/cdk";
import { strictCsp } from "kit-on-lambda/csp";

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The basic example with the opt-in CSP report endpoint. The app is built with
 * `strictCsp({ reportPath })` (see examples/basic/vite.config.ts) and the stack adds the
 * matching `Reporting-Endpoints` header.
 */
export class CspReportingStack extends Stack {
  constructor(scope: App, id: string, props: StackProps) {
    super(scope, id, props);

    const { headers } = strictCsp({ reportPath: cspReportPath });
    const responseHeadersPolicy = new ResponseHeadersPolicy(this, "Headers", {
      securityHeadersBehavior: headers.securityHeadersBehavior,
      customHeadersBehavior: headers.customHeadersBehavior,
    });

    const sk = new SvelteKit(this, "App", {
      buildDirectory: join(__dirname, "../../basic/build-bun"),
      runtime: "node",
      invokeMode: InvokeMode.RESPONSE_STREAM,
      responseHeadersPolicy,
      cspReporting: true,
      cspReportOnly: true,
    });

    const { cspReporting } = sk;
    if (cspReporting == null) throw new Error("cspReporting is enabled but missing");

    const { cspReportOnly } = sk;
    if (cspReportOnly == null) throw new Error("cspReportOnly is enabled but missing");

    // The KeyValueStore data plane is not reachable from every machine that runs the integration
    // test, so the test reads and writes the store through this function.
    const admin = new Nodejs26Function(this, "KvsAdmin", {
      entry: bundleKvsAdmin(),
      handler: "kvs-admin-handler.handler",
      timeout: Duration.minutes(1),
      environment: { STORE_ARN: cspReportOnly.store.keyValueStoreArn },
    });
    admin.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "cloudfront-keyvaluestore:DescribeKeyValueStore",
          "cloudfront-keyvaluestore:ListKeys",
          "cloudfront-keyvaluestore:UpdateKeys",
          "cloudfront-keyvaluestore:GetKey",
        ],
        resources: [cspReportOnly.store.keyValueStoreArn],
      }),
    );

    new CfnOutput(this, "DistributionUrl", {
      value: `https://${sk.distribution.distributionDomainName}`,
    });
    new CfnOutput(this, "ReportFunctionName", { value: cspReporting.handler.functionName });
    new CfnOutput(this, "ReportSiteName", { value: cspReporting.siteName });
    new CfnOutput(this, "ReportTableName", { value: cspReporting.table.tableName });
    new CfnOutput(this, "CspReportOnlyStoreArn", { value: cspReportOnly.store.keyValueStoreArn });
    new CfnOutput(this, "KvsAdminFunctionName", { value: admin.functionName });
  }
}

/**
 * Bundles the test-only KeyValueStore function. SigV4a is not part of the Lambda runtime SDK,
 * so the handler ships with its own client.
 */
function bundleKvsAdmin(): string {
  const outdir = mkdtempSync(join(tmpdir(), "kvs-admin-"));
  const result = spawnSync(
    "bun",
    [
      "build",
      join(__dirname, "kvs-admin-handler.ts"),
      "--target",
      "node",
      "--format",
      "esm",
      "--external",
      "@aws-sdk/client-s3",
      "--outdir",
      outdir,
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    throw new Error(`Bundling the KeyValueStore test function failed: ${result.stderr}`);
  }
  writeFileSync(join(outdir, "package.json"), '{"type":"module"}\n');
  return `${outdir}/`;
}
