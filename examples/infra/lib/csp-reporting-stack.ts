import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { CfnOutput, Stack, type StackProps } from "aws-cdk-lib";
import { type App } from "aws-cdk-lib";
import { ResponseHeadersPolicy } from "aws-cdk-lib/aws-cloudfront";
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
    });

    const { cspReporting } = sk;
    if (cspReporting == null) throw new Error("cspReporting is enabled but missing");

    new CfnOutput(this, "DistributionUrl", {
      value: `https://${sk.distribution.distributionDomainName}`,
    });
    new CfnOutput(this, "ReportFunctionName", { value: cspReporting.handler.functionName });
    new CfnOutput(this, "ReportSiteName", { value: cspReporting.siteName });
    new CfnOutput(this, "ReportTableName", { value: cspReporting.table.tableName });
  }
}
