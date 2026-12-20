import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { HttpApi, HttpMethod } from "aws-cdk-lib/aws-apigatewayv2";
import { HttpLambdaIntegration } from "aws-cdk-lib/aws-apigatewayv2-integrations";
import { ResponseHeadersPolicy } from "aws-cdk-lib/aws-cloudfront";
import { HttpOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { InvokeMode } from "aws-cdk-lib/aws-lambda";

import { SvelteKit } from "../cdk.js";

let buildDirectory: string;

beforeAll(() => {
  buildDirectory = mkdtempSync(join(tmpdir(), "kit-on-lambda-test-"));
  mkdirSync(join(buildDirectory, "server"), { recursive: true });
  mkdirSync(join(buildDirectory, "client"), { recursive: true });
  writeFileSync(join(buildDirectory, "routes.json"), JSON.stringify(["favicon.png", "_app/*"]));
  writeFileSync(join(buildDirectory, "server", "handler.js"), "export function handler() {}");
  writeFileSync(join(buildDirectory, "server", "stream.js"), "export function handler() {}");
  writeFileSync(join(buildDirectory, "client", "favicon.png"), "");
});

afterAll(() => {
  rmSync(buildDirectory, { recursive: true, force: true });
});

describe("SvelteKit responseHeadersPolicy", () => {
  it("attaches the policy to the default and every static asset behavior", () => {
    const app = new App();
    const stack = new Stack(app, "Test");
    const responseHeadersPolicy = new ResponseHeadersPolicy(stack, "Headers", {});

    new SvelteKit(stack, "Site", { runtime: "node", buildDirectory, responseHeadersPolicy });

    const template = Template.fromStack(stack);
    const [distribution] = Object.values(template.findResources("AWS::CloudFront::Distribution"));
    const config = distribution?.Properties.DistributionConfig;
    const behaviors = [config.DefaultCacheBehavior, ...config.CacheBehaviors];

    expect(behaviors.length).toBe(3);
    for (const behavior of behaviors) {
      expect(behavior.ResponseHeadersPolicyId).toBeDefined();
    }
  });
});

describe("SvelteKit with Function URL (default)", () => {
  it("creates a Lambda Function URL with RESPONSE_STREAM by default", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Url", {
      AuthType: "NONE",
      InvokeMode: "RESPONSE_STREAM",
    });
  });

  it("creates a Lambda Function URL with BUFFERED when specified", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Url", {
      AuthType: "NONE",
      InvokeMode: "BUFFERED",
    });
  });

  it("creates a Secrets Manager secret for origin token", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::SecretsManager::Secret", {
      GenerateSecretString: {
        ExcludePunctuation: true,
        PasswordLength: 128,
      },
    });
  });

  it("creates a CloudFront distribution", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::Distribution", 1);
  });

  it("creates a private S3 bucket for static assets", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    // Assets are served via a REST S3 origin with OAC, so the bucket is fully
    // private — no website configuration, all public access blocked.
    template.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
    });

    const buckets = template.findResources("AWS::S3::Bucket");
    for (const bucket of Object.values(buckets)) {
      expect(bucket.Properties?.WebsiteConfiguration).toBeUndefined();
    }
  });

  it("serves assets via CloudFront Origin Access Control", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::CloudFront::OriginAccessControl", {
      OriginAccessControlConfig: {
        OriginAccessControlOriginType: "s3",
        SigningBehavior: "always",
        SigningProtocol: "sigv4",
      },
    });
  });

  it("does not create an HTTP API Gateway", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::ApiGatewayV2::Api", 0);
  });

  it("uses the stream handler when invokeMode is RESPONSE_STREAM", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.RESPONSE_STREAM,
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "stream.handler",
    });
  });

  it("uses the buffered handler when invokeMode is BUFFERED", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "handler.handler",
    });
  });

  it("exposes distribution and handler properties", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const site = new SvelteKit(stack, "Site", {
      runtime: "node",
      buildDirectory,
    });

    expect(site.distribution).toBeDefined();
    expect(site.handler).toBeDefined();
  });
});

describe("SvelteKit with toDefaultOrigin (HTTP API Gateway)", () => {
  it("uses the provided origin instead of Function URL", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        api.addRoutes({ path: "/", methods: [HttpMethod.ANY], integration });

        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::ApiGatewayV2::Api", 1);
  });

  it("does not create a Function URL", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::Lambda::Url", 0);
  });

  it("does not create an origin token secret", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::SecretsManager::Secret", 0);
  });

  it("uses the buffered handler when invokeMode is BUFFERED", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    const template = Template.fromStack(stack);

    template.hasResourceProperties("AWS::Lambda::Function", {
      Handler: "handler.handler",
    });
  });

  it("creates a CloudFront distribution", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    const template = Template.fromStack(stack);

    template.resourceCountIs("AWS::CloudFront::Distribution", 1);
  });

  it("exposes distribution and handler properties", () => {
    const app = new App();
    const stack = new Stack(app, "Test");

    const api = new HttpApi(stack, "Api");

    const site = new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: ({ handler }) => {
        const integration = new HttpLambdaIntegration("Integration", handler);
        api.addRoutes({ path: "/{proxy+}", methods: [HttpMethod.ANY], integration });
        return new HttpOrigin("example.execute-api.us-east-1.amazonaws.com");
      },
    });

    expect(site.distribution).toBeDefined();
    expect(site.handler).toBeDefined();
  });
});

describe("SvelteKit origin protection environment", () => {
  function handlerEnvironment(template: Template): Record<string, unknown> {
    const environments: Array<Record<string, unknown>> = [];
    for (const fn of Object.values(template.findResources("AWS::Lambda::Function"))) {
      const variables: unknown = fn.Properties.Environment?.Variables;
      if (variables == null || typeof variables !== "object") continue;
      if ("ORIGIN_TOKEN" in variables || "KIT_ON_LAMBDA_CUSTOM_ORIGIN" in variables) {
        environments.push({ ...variables });
      }
    }
    expect(environments.length).toBe(1);
    return environments[0] ?? {};
  }

  it("sets ORIGIN_TOKEN and no custom origin marker with the default origin", () => {
    const stack = new Stack(new App(), "Test");

    new SvelteKit(stack, "Site", { runtime: "node", buildDirectory });

    const environment = handlerEnvironment(Template.fromStack(stack));
    expect(environment.ORIGIN_TOKEN).toBeDefined();
    expect(environment.KIT_ON_LAMBDA_CUSTOM_ORIGIN).toBeUndefined();
  });

  it("sets the custom origin marker and no ORIGIN_TOKEN with a custom toDefaultOrigin", () => {
    const stack = new Stack(new App(), "Test");

    new SvelteKit(stack, "Site", {
      runtime: "node",
      invokeMode: InvokeMode.BUFFERED,
      buildDirectory,
      toDefaultOrigin: () => new HttpOrigin("example.execute-api.us-east-1.amazonaws.com"),
    });

    const environment = handlerEnvironment(Template.fromStack(stack));
    expect(environment.KIT_ON_LAMBDA_CUSTOM_ORIGIN).toBe("true");
    expect(environment.ORIGIN_TOKEN).toBeUndefined();
  });
});

describe("SvelteKit asset deployment", () => {
  type Resources = Record<
    string,
    { Type: string; Properties: Record<string, unknown>; DependsOn?: Array<string> }
  >;

  function synth(): Resources {
    const directory = mkdtempSync(join(tmpdir(), "kit-on-lambda-assets-"));
    mkdirSync(join(directory, "server"), { recursive: true });
    mkdirSync(join(directory, "client", "_app", "immutable", "entry"), { recursive: true });
    mkdirSync(join(directory, "prerendered"), { recursive: true });
    writeFileSync(join(directory, "routes.json"), JSON.stringify(["_app/*"]));
    writeFileSync(join(directory, "server", "handler.js"), "export function handler() {}");
    writeFileSync(join(directory, "server", "stream.js"), "export function handler() {}");
    writeFileSync(join(directory, "client", "_app", "immutable", "entry", "app.abc.js"), "");
    writeFileSync(join(directory, "client", "_app", "version.json"), "{}");
    writeFileSync(join(directory, "prerendered", "about.html"), "<html></html>");

    const app = new App();
    const stack = new Stack(app, "Test");
    new SvelteKit(stack, "Site", { runtime: "node", buildDirectory: directory });
    const resources: Resources = Template.fromStack(stack).toJSON().Resources;
    rmSync(directory, { recursive: true, force: true });

    return resources;
  }

  function findOne(resources: Resources, predicate: (id: string, type: string) => boolean) {
    const entry = Object.entries(resources).find(([id, resource]) => predicate(id, resource.Type));
    if (entry == null) throw new Error("resource not found");

    return entry;
  }

  it("updates the handler only after every asset is uploaded", () => {
    const resources = synth();
    const uploads = Object.entries(resources).filter(
      ([, resource]) => resource.Type === "Custom::CDKBucketDeployment",
    );
    const [, handler] = findOne(
      resources,
      (id, type) => type === "AWS::Lambda::Function" && id.startsWith("SiteHandler"),
    );

    expect(uploads.length).toBeGreaterThan(0);
    for (const [uploadId, upload] of uploads) {
      expect(handler.DependsOn ?? []).toContain(uploadId);
      expect(upload.Properties["Prune"]).toBe(false);
      expect(upload.Properties["DistributionId"]).toBeUndefined();
    }
  });

  it("deletes old files and invalidates only after the handler and the distribution", () => {
    const resources = synth();
    const [handlerId] = findOne(
      resources,
      (id, type) => type === "AWS::Lambda::Function" && id.startsWith("SiteHandler"),
    );
    const [distributionId] = findOne(
      resources,
      (_, type) => type === "AWS::CloudFront::Distribution",
    );
    const [, finalize] = findOne(
      resources,
      (_, type) => type === "Custom::BeesolveStagedBucketDeployment",
    );

    expect(finalize.DependsOn).toEqual(expect.arrayContaining([handlerId, distributionId]));
    expect(finalize.Properties["DistributionId"]).toEqual({ Ref: distributionId });
  });

  it("lets the asset deployment role invalidate, so the pre-2.4.2 deployment can be deleted", () => {
    const resources = synth();
    const [, upload] = findOne(resources, (_, type) => type === "Custom::CDKBucketDeployment");
    const [distributionId] = findOne(
      resources,
      (_, type) => type === "AWS::CloudFront::Distribution",
    );
    const [, policy] = findOne(
      resources,
      (id, type) =>
        type === "AWS::IAM::Policy" && id.startsWith("SiteLegacyDeploymentInvalidation"),
    );
    const providerId = getAttId(upload.Properties["ServiceToken"]);
    const [, provider] = findOne(resources, (id) => id === providerId);
    const roleId = getAttId(provider.Properties["Role"]);
    const document = JSON.stringify(policy.Properties["PolicyDocument"]);

    expect(policy.Properties["Roles"]).toEqual([{ Ref: roleId }]);
    expect(document).toContain("cloudfront:CreateInvalidation");
    expect(document).toContain(distributionId);
  });
});

function getAttId(value: unknown): string | undefined {
  if (value == null || typeof value !== "object" || !("Fn::GetAtt" in value)) return undefined;
  const getAtt: unknown = value["Fn::GetAtt"];

  return Array.isArray(getAtt) && typeof getAtt[0] === "string" ? getAtt[0] : undefined;
}
