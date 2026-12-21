import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { App, Stack } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";

import { SvelteKit, cspReportPath } from "../cdk.js";

let buildDirectory: string;
let bareDirectory: string;

function createBuild(prefix: string, withMap: boolean): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(directory, "server"), { recursive: true });
  mkdirSync(join(directory, "client"), { recursive: true });
  mkdirSync(join(directory, "prerendered", "docs"), { recursive: true });
  writeFileSync(
    join(directory, "routes.json"),
    JSON.stringify(["favicon.png", "prerendered.html", "docs/index.html", "_app/immutable/*"]),
  );
  writeFileSync(join(directory, "server", "handler.js"), "export function handler() {}");
  writeFileSync(join(directory, "server", "stream.js"), "export function handler() {}");
  writeFileSync(join(directory, "client", "favicon.png"), "");
  writeFileSync(join(directory, "prerendered", "prerendered.html"), "<html></html>");
  writeFileSync(join(directory, "prerendered", "docs", "index.html"), "<html></html>");
  if (withMap) {
    writeFileSync(
      join(directory, "csp-report-only.json"),
      JSON.stringify({
        version: 1,
        base: "default-src 'self'",
        pages: { "/prerendered.html": "sha256-a|", "/docs/index.html": "sha256-b|" },
      }),
    );
  }
  return directory;
}

beforeAll(() => {
  buildDirectory = createBuild("kit-on-lambda-report-only-", true);
  bareDirectory = createBuild("kit-on-lambda-report-only-bare-", false);
});

afterAll(() => {
  rmSync(buildDirectory, { recursive: true, force: true });
  rmSync(bareDirectory, { recursive: true, force: true });
});

function synth(
  props: {
    cspReportOnly?: true | { enabled?: boolean; allowPrefixes?: Array<string> };
    basicAuth?: boolean;
    cspReporting?: boolean;
    buildDirectory?: string;
  } = {},
) {
  const stack = new Stack(new App(), "Test");
  new SvelteKit(stack, "Site", {
    runtime: "node",
    buildDirectory: props.buildDirectory ?? buildDirectory,
    cspReportOnly: props.cspReportOnly,
    cspReporting: props.cspReporting ? true : undefined,
    basicHttpAuthentication: props.basicAuth ? { username: "u", password: "p" } : undefined,
  });
  return Template.fromStack(stack);
}

function behaviors(template: Template): {
  default: Record<string, any>;
  others: Array<Record<string, any>>;
} {
  const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution"));
  const config = distribution?.Properties.DistributionConfig;
  return { default: config.DefaultCacheBehavior, others: config.CacheBehaviors };
}

const viewerResponse = (behavior: Record<string, any>) =>
  (behavior.FunctionAssociations ?? []).filter(
    (association: any) => association.EventType === "viewer-response",
  );

describe("cspReportOnly", () => {
  it("creates an empty KeyValueStore and a function that uses it", () => {
    const template = synth({ cspReportOnly: true });

    const [store] = Object.values(template.findResources("AWS::CloudFront::KeyValueStore"));
    expect(store).toBeDefined();
    expect(store?.Properties.ImportSource).toBeUndefined();
    template.hasResourceProperties("AWS::CloudFront::Function", {
      FunctionConfig: {
        Runtime: "cloudfront-js-2.0",
        KeyValueStoreAssociations: [{ KeyValueStoreARN: expect.anything() }],
      },
    });
  });

  it("attaches the viewer-response function only to matching static behaviors", () => {
    const { default: defaultBehavior, others } = behaviors(
      synth({ cspReportOnly: true, cspReporting: true }),
    );

    expect(viewerResponse(defaultBehavior)).toEqual([]);
    for (const pattern of ["prerendered.html", "docs/index.html"]) {
      expect(viewerResponse(others.find((item) => item.PathPattern === pattern)!)).toHaveLength(1);
    }
    for (const pattern of ["favicon.png", "_app/immutable/*", cspReportPath]) {
      expect(viewerResponse(others.find((item) => item.PathPattern === pattern)!)).toEqual([]);
    }
  });

  it("passes the sync properties to the custom resource", () => {
    const template = synth({ cspReportOnly: { enabled: false, allowPrefixes: ["/docs/"] } });

    template.hasResourceProperties("AWS::CloudFormation::CustomResource", {
      StoreArn: Match.anyValue(),
      MapBucket: Match.anyValue(),
      MapKey: Match.anyValue(),
      Enabled: "false",
      AllowPrefixes: ["/docs/"],
    });
  });

  it("limits the sync function to the store and the map asset", () => {
    const template = synth({ cspReportOnly: true });

    const statements = Object.values(template.findResources("AWS::IAM::Policy")).flatMap(
      (policy) => policy.Properties.PolicyDocument.Statement,
    );
    const kvs = statements.filter((statement: any) =>
      JSON.stringify(statement.Action).includes("cloudfront-keyvaluestore"),
    );
    expect(kvs).toHaveLength(1);
    expect(kvs[0].Action).toEqual([
      "cloudfront-keyvaluestore:DescribeKeyValueStore",
      "cloudfront-keyvaluestore:ListKeys",
      "cloudfront-keyvaluestore:UpdateKeys",
      "cloudfront-keyvaluestore:GetKey",
    ]);
    expect(kvs[0].Resource).not.toBe("*");
  });

  it("uploads assets only after the sync resource", () => {
    const template = synth({ cspReportOnly: true });

    const resources = template.toJSON().Resources as Record<string, any>;
    const sync = Object.keys(resources).find(
      (key) => resources[key].Type === "AWS::CloudFormation::CustomResource",
    );
    const dependents = Object.values(resources).filter((resource: any) =>
      (resource.DependsOn ?? []).includes(sync),
    );
    expect(sync).toBeDefined();
    expect(dependents.length).toBeGreaterThan(0);
  });

  it("works with basic authentication and keeps it off the static behaviors", () => {
    const template = synth({ cspReportOnly: true, basicAuth: true, cspReporting: true });

    const { default: defaultBehavior, others } = behaviors(template);
    expect(defaultBehavior.FunctionAssociations).toEqual([
      { EventType: "viewer-request", FunctionARN: expect.anything() },
    ]);
    expect(viewerResponse(defaultBehavior)).toEqual([]);
    const report = others.find((item) => item.PathPattern === cspReportPath);
    expect(viewerResponse(report!)).toEqual([]);
    const page = others.find((item) => item.PathPattern === "prerendered.html");
    expect(page?.FunctionAssociations).toEqual([
      { EventType: "viewer-response", FunctionARN: expect.anything() },
    ]);
    template.resourceCountIs("AWS::CloudFront::Function", 2);
  });

  it("throws when csp-report-only.json is missing", () => {
    expect(() => synth({ cspReportOnly: true, buildDirectory: bareDirectory })).toThrow(
      "csp-report-only.json",
    );
  });

  it("adds nothing without the prop", () => {
    const template = synth({ buildDirectory: bareDirectory });

    template.resourceCountIs("AWS::CloudFront::KeyValueStore", 0);
    template.resourceCountIs("AWS::CloudFormation::CustomResource", 0);
    template.resourceCountIs("AWS::CloudFront::Function", 0);
  });
});
