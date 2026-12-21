import { fileURLToPath } from "node:url";

import type { Nodejs26FunctionProps } from "@beesolve/cdk-constructs";
import { Nodejs26Function } from "@beesolve/cdk-constructs";
import { protectedFunctionUrlOrigin } from "@beesolve/lambda-function-url-protection";
import { Duration, RemovalPolicy } from "aws-cdk-lib";
import {
  AllowedMethods,
  CachePolicy,
  OriginRequestHeaderBehavior,
  OriginRequestPolicy,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import type { Distribution, IFunction } from "aws-cdk-lib/aws-cloudfront";
import { FunctionEventType } from "aws-cdk-lib/aws-cloudfront";
import {
  Dashboard,
  GraphWidget,
  GraphWidgetView,
  LogQueryWidget,
  MathExpression,
  Metric,
  TextWidget,
} from "aws-cdk-lib/aws-cloudwatch";
import { AttributeType, BillingMode, Table } from "aws-cdk-lib/aws-dynamodb";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { InvokeMode } from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";

/**
 * Path of the CloudFront behavior that receives reports. Use it as `report-uri`.
 */
export const cspReportPath = "/_csp-report";

/**
 * Name of the reporting endpoint used by `report-to csp-endpoint`.
 */
export const cspReportingEndpointName = "csp-endpoint";

/**
 * Value of the `Reporting-Endpoints` response header that `report-to csp-endpoint` needs.
 */
export const cspReportingEndpointsHeader = `${cspReportingEndpointName}="${cspReportPath}"`;

const metricsNamespace = "KitOnLambda/Csp";
const defaultMaxBodyBytes = 8192;
const siteNamePattern = /^[A-Za-z0-9_./:@+ -]{1,255}$/;

export type CspReportingProps = {
  /**
   * How long an aggregated violation stays in the table after its last report.
   *
   * @default Duration.days(30)
   */
  readonly retention?: Duration;

  /**
   * Reports with a larger body are rejected with 413 before any write.
   *
   * @default 8192
   */
  readonly maxBodyBytes?: number;

  /**
   * Distinct violations one Lambda instance writes per minute. Further ones are counted as
   * rejected.
   *
   * @default 60
   */
  readonly maxKeysPerMinute?: number;

  /**
   * Store writes one Lambda instance makes per minute, counting repeats of the same violation.
   * Further reports are accepted with 204, not stored, and counted as rejected.
   *
   * @default 300
   */
  readonly maxWritesPerMinute?: number;

  /**
   * Value of the `Site` dimension on every metric and of the dashboard filter. It tells apart
   * several apps in one account and region, which share the `KitOnLambda/Csp` namespace. It is
   * set by the construct and never read from a request. Allowed: letters, digits and
   * `_ . / : @ + -` and space, up to 255 characters.
   *
   * @default The construct path, with other characters replaced by `-`.
   */
  readonly siteName?: string;

  /**
   * Caps concurrent executions of the report function, which bounds cost during a report flood.
   * Pass `undefined` explicitly through `lambdaProps` to remove the cap, for example in accounts
   * with a low concurrency quota (reserving needs at least 10 unreserved executions).
   *
   * @default 5
   */
  readonly reservedConcurrentExecutions?: number;

  /**
   * @default RemovalPolicy.DESTROY
   */
  readonly removalPolicy?: RemovalPolicy;

  /**
   * Override report function options.
   */
  readonly lambdaProps?: Omit<Nodejs26FunctionProps, "entry" | "handler">;

  /**
   * Directory with the prebuilt `handler.js`. Only for tests and custom builds.
   *
   * @default The handler shipped with this package.
   */
  readonly handlerDirectory?: string;
};

/**
 * Opt-in CSP report endpoint: a Lambda behind a same-origin `/_csp-report` CloudFront behavior,
 * a DynamoDB table with the aggregated violations and a CloudWatch dashboard.
 *
 * Pass it to `SvelteKit` as `cspReporting`, which calls `addToDistribution` for you. If you
 * create it yourself you must call `addToDistribution`: it gives the function the `ORIGIN_TOKEN`
 * that `@beesolve/lambda-function-url-protection` requires at init, and without it the function
 * fails every invocation.
 */
export class CspReporting extends Construct {
  readonly handler: Nodejs26Function;
  readonly table: Table;
  readonly dashboard: Dashboard;
  /**
   * Value of the `Site` metric dimension.
   */
  readonly siteName: string;
  private readonly originRequestPolicy: OriginRequestPolicy;

  constructor(scope: Construct, id: string, props: CspReportingProps = {}) {
    super(scope, id);

    const {
      retention = Duration.days(30),
      maxBodyBytes = defaultMaxBodyBytes,
      maxKeysPerMinute = 60,
      maxWritesPerMinute = 300,
      siteName = this.node.path.replace(/[^A-Za-z0-9_./:@+ -]/g, "-").slice(0, 255),
      reservedConcurrentExecutions = 5,
      removalPolicy = RemovalPolicy.DESTROY,
      lambdaProps = {},
      handlerDirectory = fileURLToPath(new URL("./files/csp-report/", import.meta.url)),
    } = props;

    if (!siteNamePattern.test(siteName)) {
      throw new Error(
        `CspReporting siteName "${siteName}" must be 1 to 255 characters of letters, digits, space and _ . / : @ + -`,
      );
    }
    this.siteName = siteName;

    this.table = new Table(this, "Table", {
      partitionKey: { name: "pk", type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "expiresAt",
      removalPolicy,
    });

    this.handler = new Nodejs26Function(this, "Handler", {
      entry: `${handlerDirectory.replace(/\/$/, "")}/`,
      handler: "handler.handler",
      memorySize: 256,
      timeout: Duration.seconds(5),
      reservedConcurrentExecutions,
      environment: {
        TABLE_NAME: this.table.tableName,
        TTL_SECONDS: String(retention.toSeconds()),
        MAX_BODY_BYTES: String(maxBodyBytes),
        MAX_KEYS_PER_MINUTE: String(maxKeysPerMinute),
        MAX_WRITES_PER_MINUTE: String(maxWritesPerMinute),
        SITE_NAME: siteName,
      },
      ...lambdaProps,
    });
    // Least privilege: grantWriteData would also allow PutItem, DeleteItem and batch writes.
    this.handler.addToRolePolicy(
      new PolicyStatement({
        actions: ["dynamodb:UpdateItem"],
        resources: [this.table.tableArn],
      }),
    );

    this.originRequestPolicy = new OriginRequestPolicy(this, "OriginRequestPolicy", {
      comment: "Forwards only content-type to the CSP report function.",
      headerBehavior: OriginRequestHeaderBehavior.allowList("content-type"),
    });

    this.dashboard = this.createDashboard();
  }

  /**
   * Adds the `/_csp-report` behavior: POST allowed, never cached, HTTPS only, only the
   * `content-type` header forwarded, no cookies and no query string.
   *
   * Required. It also adds the `ORIGIN_TOKEN` environment variable to the report function,
   * which the origin protection needs at init. `SvelteKit` calls it for `cspReporting`.
   *
   * Pass `viewerRequestFunction` to guard the endpoint, for example with the Basic
   * authentication function of the site. `SvelteKit` does this when `basicHttpAuthentication`
   * is set.
   */
  addToDistribution(
    distribution: Distribution,
    props: { viewerRequestFunction?: IFunction } = {},
  ): void {
    distribution.addBehavior(
      cspReportPath,
      protectedFunctionUrlOrigin({ handler: this.handler, invokeMode: InvokeMode.BUFFERED }),
      {
        viewerProtocolPolicy: ViewerProtocolPolicy.HTTPS_ONLY,
        // CDK only offers GET/HEAD, GET/HEAD/OPTIONS or all methods. The handler answers 405
        // to everything except POST.
        allowedMethods: AllowedMethods.ALLOW_ALL,
        cachePolicy: CachePolicy.CACHING_DISABLED,
        originRequestPolicy: this.originRequestPolicy,
        functionAssociations:
          props.viewerRequestFunction != null
            ? [
                {
                  eventType: FunctionEventType.VIEWER_REQUEST,
                  function: props.viewerRequestFunction,
                },
              ]
            : undefined,
      },
    );
  }

  private createDashboard(): Dashboard {
    const search = (metricName: string, period: number) =>
      `SEARCH('{${metricsNamespace},Site,Directive,Disposition} Site="${this.siteName}" MetricName="${metricName}"', 'Sum', ${period})`;

    const plain = (metricName: string) =>
      new Metric({
        namespace: metricsNamespace,
        metricName,
        dimensionsMap: { Site: this.siteName },
        statistic: "Sum",
        period: Duration.minutes(5),
      });

    const dashboard = new Dashboard(this, "Dashboard");
    dashboard.addWidgets(
      new TextWidget({
        width: 24,
        height: 2,
        markdown:
          "# CSP violations\nReports received at `/_csp-report`. Browser extension noise is counted as ignored and never stored.",
      }),
    );
    dashboard.addWidgets(
      new GraphWidget({
        title: "Violations by directive",
        width: 12,
        stacked: true,
        left: [
          new MathExpression({
            expression: search("ViolationCount", 300),
            label: "",
            period: Duration.minutes(5),
          }),
        ],
      }),
      new GraphWidget({
        title: "Top directives (last 24 hours)",
        width: 12,
        view: GraphWidgetView.BAR,
        left: [
          new MathExpression({
            expression: `SORT(${search("ViolationCount", 86400)}, SUM, DESC, 10)`,
            label: "",
            period: Duration.days(1),
          }),
        ],
      }),
    );
    dashboard.addWidgets(
      new GraphWidget({
        title: "Ignored and rejected reports",
        width: 8,
        left: [plain("IgnoredCount"), plain("RejectedCount")],
      }),
      new GraphWidget({
        title: "Report function errors and throttles",
        width: 8,
        left: [this.handler.metricErrors(), this.handler.metricThrottles()],
      }),
      new GraphWidget({
        title: "DynamoDB consumed write units",
        width: 8,
        left: [this.table.metricConsumedWriteCapacityUnits()],
      }),
    );
    dashboard.addWidgets(
      new LogQueryWidget({
        title: "Top blocked URIs by document path",
        width: 24,
        logGroupNames: [this.handler.logGroup.logGroupName],
        queryLines: [
          `filter ispresent(blockedUri) and Site = "${this.siteName}"`,
          "stats sum(ViolationCount) as hits by documentPath, Directive, blockedUri",
          "sort hits desc",
          "limit 20",
        ],
      }),
    );
    return dashboard;
  }
}
