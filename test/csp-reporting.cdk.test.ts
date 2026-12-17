import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CachePolicy } from "aws-cdk-lib/aws-cloudfront";

import { SvelteKit, cspReportPath, cspReportingEndpointsHeader } from "../cdk.js";

let buildDirectory: string;
let handlerDirectory: string;

beforeAll(() => {
  buildDirectory = mkdtempSync(join(tmpdir(), "kit-on-lambda-csp-"));
  mkdirSync(join(buildDirectory, "server"), { recursive: true });
  mkdirSync(join(buildDirectory, "client"), { recursive: true });
  writeFileSync(join(buildDirectory, "routes.json"), JSON.stringify(["favicon.png"]));
  writeFileSync(join(buildDirectory, "server", "stream.js"), "export function handler() {}");
  writeFileSync(join(buildDirectory, "client", "favicon.png"), "");
  handlerDirectory = join(buildDirectory, "csp-report");
  mkdirSync(handlerDirectory, { recursive: true });
  writeFileSync(join(handlerDirectory, "handler.js"), "export function handler() {}");
});

afterAll(() => {
  rmSync(buildDirectory, { recursive: true, force: true });
});

function synth(cspReporting?: true) {
  const stack = new Stack(new App(), "Test");
  newSite(stack, cspReporting);
  return Template.fromStack(stack);
}

function newSite(stack: Stack, cspReporting?: true) {
  return new SvelteKit(stack, "Site", {
    runtime: "node",
    buildDirectory,
    cspReporting: cspReporting == null ? undefined : { handlerDirectory },
  });
}

function behaviors(template: Template): Array<Record<string, unknown>> {
  const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution"));
  return distribution?.Properties.DistributionConfig.CacheBehaviors;
}

describe("CspReporting", () => {
  it("registers a POST behavior that is never cached", () => {
    const template = synth(true);

    const behavior = behaviors(template).find((item) => item.PathPattern === cspReportPath);
    expect(behavior).toBeDefined();
    expect(behavior?.AllowedMethods).toContain("POST");
    expect(behavior?.ViewerProtocolPolicy).toBe("https-only");
    expect(behavior?.CachePolicyId).toBe(CachePolicy.CACHING_DISABLED.cachePolicyId);
    template.hasResourceProperties("AWS::CloudFront::OriginRequestPolicy", {
      OriginRequestPolicyConfig: {
        HeadersConfig: { HeaderBehavior: "whitelist", Headers: ["content-type"] },
        CookiesConfig: { CookieBehavior: "none" },
        QueryStringsConfig: { QueryStringBehavior: "none" },
      },
    });
  });

  it("creates a TTL table, a capped function and a dashboard", () => {
    const template = synth(true);

    template.hasResourceProperties("AWS::DynamoDB::Table", {
      BillingMode: "PAY_PER_REQUEST",
      TimeToLiveSpecification: { AttributeName: "expiresAt", Enabled: true },
    });
    template.hasResourceProperties("AWS::Lambda::Function", {
      ReservedConcurrentExecutions: 5,
      Environment: {
        Variables: {
          TTL_SECONDS: String(30 * 24 * 60 * 60),
          MAX_BODY_BYTES: "8192",
        },
      },
    });
    template.resourceCountIs("AWS::CloudWatch::Dashboard", 1);
  });

  it("grants the function only dynamodb:UpdateItem on the table", () => {
    const template = synth(true);

    const policies = Object.values(template.findResources("AWS::IAM::Policy"));
    const statements = policies
      .flatMap((policy) => policy.Properties.PolicyDocument.Statement)
      .filter((statement: unknown) => JSON.stringify(statement).includes("dynamodb:"));

    expect(statements).toHaveLength(1);
    expect(statements[0]?.Action).toBe("dynamodb:UpdateItem");
  });

  it("adds no resources without the prop", () => {
    const template = synth();

    template.resourceCountIs("AWS::DynamoDB::Table", 0);
    template.resourceCountIs("AWS::CloudWatch::Dashboard", 0);
    expect(behaviors(template).some((item) => item.PathPattern === cspReportPath)).toBe(false);
  });

  it("exposes the Reporting-Endpoints header value", () => {
    expect(cspReportingEndpointsHeader).toBe('csp-endpoint="/_csp-report"');
  });
});
