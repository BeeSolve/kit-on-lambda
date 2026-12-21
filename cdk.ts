import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import type { Nodejs26FunctionProps } from "@beesolve/cdk-constructs";
import { Nodejs26Function, StagedBucketDeployment } from "@beesolve/cdk-constructs";
import type { BunFunctionProps } from "@beesolve/lambda-bun-runtime";
import { BunFunction } from "@beesolve/lambda-bun-runtime";
import { protectedFunctionUrlOrigin } from "@beesolve/lambda-function-url-protection";
import { LambdaKeepActive } from "@beesolve/lambda-keep-active";
import { CfnOutput, Duration, Stack } from "aws-cdk-lib";
import type {
  DistributionProps,
  IResponseHeadersPolicy,
  OriginBase,
} from "aws-cdk-lib/aws-cloudfront";
import {
  AllowedMethods,
  CachePolicy,
  Function as CloudfrontFunction,
  Distribution,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  OriginRequestPolicy,
  PriceClass,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { Policy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import type { Function } from "aws-cdk-lib/aws-lambda";
import { InvokeMode, LoggingFormat } from "aws-cdk-lib/aws-lambda";
import { BlockPublicAccess, Bucket, HttpMethods } from "aws-cdk-lib/aws-s3";
import { BucketDeployment } from "aws-cdk-lib/aws-s3-deployment";
import { Construct } from "constructs";

import { CspReportOnly } from "./csp-report-only-cdk.js";
import type { CspReportingProps } from "./csp-reporting.js";
import { CspReporting } from "./csp-reporting.js";
import { assertUnreachable } from "./util.js";

export * from "./csp-report-only-cdk.js";
export * from "./csp-reporting.js";

type BaseProps = {
  /**
   * Path to the SvelteKit build output directory.
   *
   * @default resolve("./build")
   */
  readonly buildDirectory?: string;

  /**
   * Override pre-set CloudFront distribution options. The `defaultBehavior` is managed
   * internally and cannot be overridden here.
   */
  readonly distributionProps?: Omit<DistributionProps, "defaultBehavior">;

  /**
   * Response headers policy attached to the default (Lambda) behavior and to every
   * static asset behavior registered from `routes.json`.
   *
   * @default No response headers policy.
   */
  readonly responseHeadersPolicy?: IResponseHeadersPolicy;

  /**
   * Adds an opt-in `/_csp-report` endpoint that collects Content Security Policy violation
   * reports on the same origin, aggregates them in DynamoDB and shows them on a CloudWatch
   * dashboard. Pass `true` for the defaults. The construct attaches the endpoint to the
   * distribution itself (`CspReporting.addToDistribution`), which the report function needs,
   * and it applies `basicHttpAuthentication` to the endpoint too.
   *
   * @default No CSP report endpoint.
   */
  readonly cspReporting?: true | CspReportingProps;

  /**
   * Sends a `Content-Security-Policy-Report-Only` header with prerendered pages, so you can
   * try a stricter policy than the enforced one without blocking anything. Pair it with
   * `cspReporting` to collect the violations.
   *
   * Needs the adapter option `csp.prerenderedReportOnly`, which writes
   * `csp-report-only.json` next to `routes.json`. The deployment throws if the file is missing.
   * A CloudFront Function on the viewer response of the static behaviors that serve prerendered
   * pages merges the page hashes into a base policy stored in a CloudFront KeyValueStore. The
   * enforcing `<meta>` policy of each page stays as it is, and a page's `<meta>` and header
   * policies both apply.
   *
   * Dynamic pages are out of scope. The default (Lambda) behavior and `/_csp-report` never get
   * the function. KeyValueStore limits apply: 5 MB in total, 1 KB values, 512 byte keys.
   *
   * Toggle it without redeploying by setting the `__flag` key of the store (`CspReportOnly.store`)
   * to `on` or `off`. A deployment only rewrites the key when `enabled` changes. Set
   * `allowPrefixes` to limit it to some paths.
   *
   * @default Not set.
   */
  readonly cspReportOnly?: true | { enabled?: boolean; allowPrefixes?: Array<string> };

  /**
   * If provided, a CloudFront function is deployed that checks Basic HTTP authentication
   * credentials against each request. It also guards the `/_csp-report` behavior when
   * `cspReporting` is set.
   */
  readonly basicHttpAuthentication?: {
    readonly username: string;
    readonly password: string;
  };

  /**
   * Provide your own LambdaKeepActive instance for reuse across multiple constructs.
   *
   * @default A new LambdaKeepActive warmer is created internally.
   */
  readonly warmer?: LambdaKeepActive;

  /**
   * Factory function that creates the default CloudFront origin from the SvelteKit Lambda handler.
   *
   * The construct passes `handler` and `invokeMode` to this function internally.
   * Override this to use a custom origin (e.g., HTTP API Gateway).
   *
   * When set, the construct sets `KIT_ON_LAMBDA_CUSTOM_ORIGIN=true` on the handler. The handler
   * then skips origin-token enforcement unless the origin sets `ORIGIN_TOKEN` itself (for example
   * by using `protectedFunctionUrlOrigin`).
   *
   * @default Function URL origin with secret-based origin token.
   */
  readonly toDefaultOrigin?: (props: {
    /**
     * SvelteKit Lambda handler.
     */
    readonly handler: Function;
    /**
     * InvokeMode selected for this deployment.
     */
    readonly invokeMode?: InvokeMode;
  }) => OriginBase;
};

type SvelteKitProps =
  | (BaseProps & {
      readonly runtime: "node";

      /**
       * @default InvokeMode.RESPONSE_STREAM
       */
      readonly invokeMode?: InvokeMode;

      /**
       * By default Lambda with 1024MB and 10s of timeout is created.
       * By default ARM architecture and Node.js 26 is used.
       *
       * You can change any Lambda function options here.
       */
      readonly lambdaProps?: Omit<Nodejs26FunctionProps, "entry" | "handler">;
    })
  | (BaseProps & {
      readonly runtime: "bun";

      /**
       * @default InvokeMode.RESPONSE_STREAM
       */
      readonly invokeMode?: InvokeMode;

      /**
       * By default Lambda with 1024MB and 10s of timeout is created.
       *
       * You can change any Lambda function options here.
       *
       * The function runs on the Bun customer-managed runtime BeeSolve publishes in
       * eu-north-1, eu-central-1, eu-west-1, us-east-1 and us-west-2. In other regions
       * publish your own runtime and set `bunRuntime: { runtimeArn, runtimeAlias }`.
       */
      readonly lambdaProps?: Omit<BunFunctionProps, "entrypoint">;
    });

export class SvelteKit extends Construct {
  readonly distribution: Distribution;
  readonly handler: Function;
  readonly cspReporting?: CspReporting;
  readonly cspReportOnly?: CspReportOnly;

  constructor(
    scope: Construct,
    id: string,
    props: SvelteKitProps = {
      runtime: "node",
    },
  ) {
    super(scope, id);

    const {
      buildDirectory = resolve(`./build`),
      distributionProps,
      toDefaultOrigin = toFunctionUrlOrigin(),
      responseHeadersPolicy,
    } = props;

    const handler = this.toHandler(props, buildDirectory);
    if (props.toDefaultOrigin != null) {
      handler.addEnvironment("KIT_ON_LAMBDA_CUSTOM_ORIGIN", "true");
    }

    const warmer = props.warmer ?? new LambdaKeepActive(this, "KeepActive");
    warmer.keepActive(handler);

    const bucket = new Bucket(this, "Assets", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      cors: [
        {
          allowedMethods: [HttpMethods.GET, HttpMethods.HEAD],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
          maxAge: 300,
        },
      ],
    });

    // Serve static assets from a REST S3 origin with Origin Access Control (OAC).
    //
    // A missing object on an S3 *website* endpoint returns an HTML error/index
    // document (Content-Type: text/html), so a missing hashed asset such as
    // `/_app/immutable/nodes/5.<hash>.js` comes back as HTML. The browser then
    // tries to parse HTML as an ES module and throws "Importing a module script
    // failed", turning a version skew or partial upload into a confusing,
    // silent styling failure instead of an honest error.
    //
    // A REST S3 origin (via OAC) returns real HTTP status codes and the object's
    // stored Content-Type metadata: a missing asset 404s cleanly and never
    // poisons module imports. OAC also keeps the bucket fully private — CloudFront
    // signs origin requests — so no public bucket policy is required.
    const s3Origin = S3BucketOrigin.withOriginAccessControl(bucket);

    const authFunction =
      props.basicHttpAuthentication != null
        ? new CloudfrontFunction(this, "AuthHandler", {
            runtime: FunctionRuntime.JS_2_0,
            code: FunctionCode.fromInline(`async function handler(event) {
            const request = event.request;
            var authString = 'Basic ' + Buffer.from("${props.basicHttpAuthentication.username}" + ':' + "${props.basicHttpAuthentication.password}").toString('base64');
            // Check for Authorization header
            if (request.headers.authorization && request.headers.authorization.value === authString) {
                return request;
            }
            // If authorization fails, return a 401 Unauthorized response
            return {
                statusCode: 401,
                statusDescription: 'Unauthorized',
                headers: {
                    'www-authenticate': { value: 'Basic realm="Restricted"' },
                    'cache-control': { value: 'no-cache' },
                },
            };
        }`),
          })
        : undefined;

    const distribution = new Distribution(this, "Distribution", {
      comment: `${this.node.path} SvelteKit distribution.`,
      defaultBehavior: {
        origin: toDefaultOrigin({
          handler,
          invokeMode: props.invokeMode,
        }),
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        originRequestPolicy: OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        responseHeadersPolicy,
        functionAssociations:
          authFunction != null
            ? [{ eventType: FunctionEventType.VIEWER_REQUEST, function: authFunction }]
            : undefined,
      },
      priceClass: PriceClass.PRICE_CLASS_100,
      ...distributionProps,
    });

    if (props.cspReporting != null) {
      this.cspReporting = new CspReporting(
        this,
        "CspReporting",
        props.cspReporting === true ? {} : props.cspReporting,
      );
      this.cspReporting.addToDistribution(distribution, { viewerRequestFunction: authFunction });
    }

    const routes: Array<string> = JSON.parse(
      readFileSync(resolve(buildDirectory, "routes.json"), "utf-8"),
    );
    let reportOnlyRoutes = new Set<string>();
    if (props.cspReportOnly != null) {
      const mapFile = resolve(buildDirectory, "csp-report-only.json");
      if (!existsSync(mapFile)) {
        throw new Error(
          `cspReportOnly needs ${mapFile}. Set the adapter option csp.prerenderedReportOnly and build again.`,
        );
      }
      this.cspReportOnly = new CspReportOnly(
        this,
        "CspReportOnly",
        props.cspReportOnly === true ? { mapFile } : { mapFile, ...props.cspReportOnly },
      );
      reportOnlyRoutes = new Set(this.cspReportOnly.routesFor(routes));
    }
    for (const route of routes) {
      distribution.addBehavior(route, s3Origin, {
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD_OPTIONS,
        originRequestPolicy: OriginRequestPolicy.USER_AGENT_REFERER_HEADERS,
        cachePolicy: CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy,
        functionAssociations:
          this.cspReportOnly != null && reportOnlyRoutes.has(route)
            ? [
                {
                  eventType: FunctionEventType.VIEWER_RESPONSE,
                  function: this.cspReportOnly.function,
                },
              ]
            : undefined,
      });
    }

    // Prerendered pages (if any) are emitted to a sibling `prerendered/` directory and are
    // uploaded to the same bucket so their routes from `routes.json` are served statically.
    const prerenderedDirectory = `${buildDirectory}/prerendered`;
    const hasPrerendered =
      existsSync(prerenderedDirectory) && readdirSync(prerenderedDirectory).length > 0;

    // The handler switches to the new build only after its assets are uploaded, and files of
    // older builds are deleted only after the handler and the distribution are updated.
    const assets = new StagedBucketDeployment(this, "AssetDeployment", {
      destinationBucket: bucket,
      sources: [
        { directory: `${buildDirectory}/client` },
        ...(hasPrerendered ? [{ directory: prerenderedDirectory }] : []),
      ],
      distribution,
      memoryLimit: 3008,
    });
    handler.node.addDependency(assets.upload);
    // New hashes must be live before the new HTML. Entries of the previous build stay.
    if (this.cspReportOnly != null) {
      assets.upload.node.addDependency(this.cspReportOnly.sync);
    }
    assets.finalizeAfter(handler, distribution);
    grantLegacyDeploymentInvalidation({ scope: this, upload: assets.upload, distribution });

    new CfnOutput(this, "CloudFrontDomain", {
      value: distribution.domainName,
    });

    this.distribution = distribution;
    this.handler = handler;
  }

  private readonly toHandler = (props: SvelteKitProps, buildDirectory: string) => {
    if (props.runtime === "bun") {
      const { invokeMode = InvokeMode.RESPONSE_STREAM, lambdaProps = {} } = props;

      return new BunFunction(this, "Handler", {
        entrypoint: `${buildDirectory}/server/${invokeMode === InvokeMode.RESPONSE_STREAM ? "stream" : "handler"}.js`,
        memorySize: 1024,
        timeout: Duration.seconds(10),
        loggingFormat: LoggingFormat.JSON,
        ...lambdaProps,
      });
    }
    if (props.runtime === "node") {
      const { invokeMode = InvokeMode.RESPONSE_STREAM, lambdaProps = {} } = props;

      return new Nodejs26Function(this, "Handler", {
        memorySize: 1024,
        timeout: Duration.seconds(10),
        entry: `${buildDirectory}/server/`,
        handler: `${invokeMode === InvokeMode.RESPONSE_STREAM ? "stream" : "handler"}.handler`,
        ...lambdaProps,
      });
    }

    assertUnreachable(props);
  };
}

/**
 * Before 2.4.2 the assets were deployed by a `BucketDeployment` with `distribution`. CDK's handler
 * invalidates that distribution even when it deletes the resource, which happens in the cleanup
 * phase of the first deploy after the upgrade. The upload no longer needs the permission, so
 * without this policy that delete fails with AccessDenied and CloudFormation retries it for minutes.
 * A separate policy keeps the upload independent of the distribution, which depends on the handler.
 *
 * todo: remove in 3.0.0 (release notes: upgrade to the latest 2.x and deploy once before 3.0.0).
 */
function grantLegacyDeploymentInvalidation(props: {
  readonly scope: Construct;
  readonly upload: Construct;
  readonly distribution: Distribution;
}): void {
  const roles = props.upload.node.children
    .filter((child): child is BucketDeployment => child instanceof BucketDeployment)
    .map((deployment) => deployment.handlerRole);
  const stack = Stack.of(props.scope);

  new Policy(props.scope, "LegacyDeploymentInvalidation", {
    roles: [...new Set(roles)],
    statements: [
      new PolicyStatement({
        actions: ["cloudfront:CreateInvalidation", "cloudfront:GetInvalidation"],
        resources: [
          `arn:${stack.partition}:cloudfront::${stack.account}:distribution/${props.distribution.distributionId}`,
        ],
      }),
    ],
  });
}

function toFunctionUrlOrigin() {
  return (props: { handler: Function; invokeMode?: InvokeMode }): OriginBase =>
    protectedFunctionUrlOrigin({ handler: props.handler, invokeMode: props.invokeMode });
}
