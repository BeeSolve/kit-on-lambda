import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { Nodejs26Function } from "@beesolve/cdk-constructs";
import { CustomResource, Duration } from "aws-cdk-lib";
import {
  Function as CloudfrontFunction,
  FunctionCode,
  FunctionRuntime,
  KeyValueStore,
} from "aws-cdk-lib/aws-cloudfront";
import { PolicyStatement } from "aws-cdk-lib/aws-iam";
import { Asset } from "aws-cdk-lib/aws-s3-assets";
import { Provider } from "aws-cdk-lib/custom-resources";
import { Construct } from "constructs";

export type CspReportOnlyProps = {
  /**
   * Path of the `csp-report-only.json` written by the adapter.
   */
  readonly mapFile: string;

  /**
   * Initial value of the `__flag` key. After the first deployment an operator can change the
   * key in the store, and a deployment only rewrites it when this prop changes.
   *
   * @default true
   */
  readonly enabled?: boolean;

  /**
   * Request path prefixes (for example `/docs/`) that get the header. Pages outside them do not.
   *
   * @default All prerendered pages.
   */
  readonly allowPrefixes?: Array<string>;

  /**
   * Directory with the prebuilt `sync.js` and `function.js`. Only for tests and custom builds.
   *
   * @default The files shipped with this package.
   */
  readonly handlerDirectory?: string;
};

/**
 * Adds a `Content-Security-Policy-Report-Only` header to prerendered pages. A CloudFront
 * Function on the viewer response looks the page up in a KeyValueStore that a custom resource
 * fills from `csp-report-only.json`.
 *
 * `SvelteKit` creates it for the `cspReportOnly` prop.
 */
export class CspReportOnly extends Construct {
  readonly store: KeyValueStore;
  readonly function: CloudfrontFunction;
  /**
   * Custom resource that fills the store. Anything that serves the new HTML depends on it.
   */
  readonly sync: CustomResource;
  private readonly pageKeys: Array<string>;

  constructor(scope: Construct, id: string, props: CspReportOnlyProps) {
    super(scope, id);

    const {
      mapFile,
      enabled = true,
      allowPrefixes,
      handlerDirectory = fileURLToPath(new URL("./files/csp-report-only/", import.meta.url)),
    } = props;
    const directory = handlerDirectory.replace(/\/$/, "");

    this.pageKeys = Object.keys(JSON.parse(readFileSync(mapFile, "utf-8")).pages ?? {});

    // No `source`: the import source cannot be changed by a stack update, so the content is
    // written by the sync custom resource.
    this.store = new KeyValueStore(this, "Store");

    this.function = new CloudfrontFunction(this, "Function", {
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromFile({ filePath: `${directory}/function.js` }),
      keyValueStore: this.store,
    });

    const map = new Asset(this, "Map", { path: mapFile });

    const handler = new Nodejs26Function(this, "SyncHandler", {
      entry: `${directory}/`,
      handler: "sync.handler",
      memorySize: 256,
      timeout: Duration.minutes(5),
    });
    handler.addToRolePolicy(
      new PolicyStatement({
        actions: [
          "cloudfront-keyvaluestore:DescribeKeyValueStore",
          "cloudfront-keyvaluestore:ListKeys",
          "cloudfront-keyvaluestore:UpdateKeys",
          "cloudfront-keyvaluestore:GetKey",
        ],
        resources: [this.store.keyValueStoreArn],
      }),
    );
    map.grantRead(handler);

    const provider = new Provider(this, "Provider", { onEventHandler: handler });

    this.sync = new CustomResource(this, "Sync", {
      serviceToken: provider.serviceToken,
      properties: {
        StoreArn: this.store.keyValueStoreArn,
        MapBucket: map.s3BucketName,
        MapKey: map.s3ObjectKey,
        Enabled: String(enabled),
        AllowPrefixes: allowPrefixes,
      },
    });
  }

  /**
   * Returns the entries of `routes.json` (`a.html`, `a/b/*`) that serve at least one page.
   */
  routesFor(routes: Array<string>): Array<string> {
    return routes.filter((route) =>
      route.endsWith("/*")
        ? this.pageKeys.some((key) => key.startsWith(`/${route.slice(0, -1)}`))
        : this.pageKeys.includes(`/${route}`),
    );
  }
}
