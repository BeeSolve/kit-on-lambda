import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { CachePolicy } from "aws-cdk-lib/aws-cloudfront";

import { CspReporting, SvelteKit, cspReportPath, cspReportingEndpointsHeader } from "../cdk.js";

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

function newSite(
  stack: Stack,
  cspReporting?: true,
  extra: { id?: string; basicHttpAuthentication?: { username: string; password: string } } = {},
) {
  const { id = "Site", ...rest } = extra;
  return new SvelteKit(stack, id, {
    runtime: "node",
    buildDirectory,
    cspReporting: cspReporting == null ? undefined : { handlerDirectory },
    ...rest,
  });
}

function reportFunctionEnvironments(template: Template): Array<Record<string, unknown>> {
  return Object.values(template.findResources("AWS::Lambda::Function"))
    .map((fn) => fn.Properties.Environment?.Variables)
    .filter((variables) => variables?.SITE_NAME != null);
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

  it("passes the site name and the write cap to the function", () => {
    const [environment] = reportFunctionEnvironments(synth(true));

    expect(environment).toMatchObject({
      SITE_NAME: "Test/Site/CspReporting",
      MAX_WRITES_PER_MINUTE: "300",
    });
  });

  it("scopes the dashboard metrics and log query to the site", () => {
    const template = synth(true);

    const [dashboard] = Object.values(template.findResources("AWS::CloudWatch::Dashboard"));
    const body = JSON.stringify(dashboard?.Properties.DashboardBody);
    expect(body).toContain("{KitOnLambda/Csp,Site,Directive,Disposition} Site=");
    expect(body.match(/Test\/Site\/CspReporting/g)).toHaveLength(5);
    expect(body).toContain("filter ispresent(blockedUri) and Site = ");
    expect(body).toContain("IgnoredCount");
  });

  it("keeps two reporting constructs in one stack apart", () => {
    const stack = new Stack(new App(), "Test");
    newSite(stack, true, { id: "First" });
    newSite(stack, true, { id: "Second" });
    const template = Template.fromStack(stack);

    const sites = reportFunctionEnvironments(template).map((variables) => variables.SITE_NAME);
    expect(new Set(sites)).toEqual(
      new Set(["Test/First/CspReporting", "Test/Second/CspReporting"]),
    );
    const dashboards = Object.values(template.findResources("AWS::CloudWatch::Dashboard")).map(
      (dashboard) => JSON.stringify(dashboard.Properties.DashboardBody),
    );
    expect(dashboards).toHaveLength(2);
    expect(dashboards.filter((body) => body.includes("Test/First/CspReporting"))).toHaveLength(1);
    expect(dashboards.filter((body) => body.includes("Test/Second/CspReporting"))).toHaveLength(1);
    expect(
      dashboards.some(
        (body) =>
          body.includes("Test/First/CspReporting") && body.includes("Test/Second/CspReporting"),
      ),
    ).toBe(false);
  });

  it("rejects a site name that could break out of the dashboard queries", () => {
    const stack = new Stack(new App(), "Test");

    expect(() => new CspReporting(stack, "Bad", { handlerDirectory, siteName: `a" OR 1` })).toThrow(
      "siteName",
    );
  });

  it("guards the report behavior with the basic authentication function", () => {
    const stack = new Stack(new App(), "Test");
    newSite(stack, true, { basicHttpAuthentication: { username: "u", password: "p" } });
    const template = Template.fromStack(stack);

    const behavior = behaviors(template).find((item) => item.PathPattern === cspReportPath);
    expect(behavior?.FunctionAssociations).toEqual([
      { EventType: "viewer-request", FunctionARN: expect.anything() },
    ]);
    const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution"));
    const defaultAssociations =
      distribution?.Properties.DistributionConfig.DefaultCacheBehavior.FunctionAssociations;
    expect(behavior?.FunctionAssociations).toEqual(defaultAssociations);
    template.resourceCountIs("AWS::CloudFront::Function", 1);
  });

  it("adds no function association without basic authentication", () => {
    const behavior = behaviors(synth(true)).find((item) => item.PathPattern === cspReportPath);

    expect(behavior?.FunctionAssociations).toBeUndefined();
  });

  it("sets ORIGIN_TOKEN through addToDistribution", () => {
    const template = synth(true);

    const [fn] = Object.values(template.findResources("AWS::Lambda::Function")).filter(
      (resource) => resource.Properties.Environment?.Variables?.SITE_NAME != null,
    );
    expect(fn?.Properties.Environment.Variables.ORIGIN_TOKEN).toBeDefined();
  });

  it("exposes the Reporting-Endpoints header value", () => {
    expect(cspReportingEndpointsHeader).toBe('csp-endpoint="/_csp-report"');
  });
});
