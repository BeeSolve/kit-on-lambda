import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  awsCli,
  buildApp,
  cdkDeploy,
  cdkDestroy,
  examplesDir,
  infraDir,
  kvsAdmin,
} from "./helpers.js";

// The report handler wraps itself in protectHandler when it loads, which requires ORIGIN_TOKEN.
// The test only needs toKey, so the import happens after the variable is set.
process.env.ORIGIN_TOKEN ??= "integ-test-origin-token";
const { toKey } = await import("../../files/csp-report/handler.js");

const runInteg = process.env.RUN_AWS_INTEG === "1";

function describeInteg(label: string, fn: () => void) {
  if (!runInteg) {
    describe.skip(`[skipped — set RUN_AWS_INTEG=1] ${label}`, fn);
  } else {
    describe(label, fn);
  }
}

interface StackOutputs {
  EsbNodeUrl: string;
  BunNodeUrl: string;
  HttpApiNodeUrl: string;
  BunBunUrl: string;
  CspUrl: string;
  CspFunctionName: string;
  CspTableName: string;
  CspSiteName: string;
  KvsAdminFunctionName: string;
}

let outputs: StackOutputs;
// Set INTEG_TIMESTAMP to reuse stacks of an earlier deploy (cdk deploy is then a quick update).
const ts = process.env.INTEG_TIMESTAMP ?? Date.now().toString();

if (runInteg) {
  beforeAll(
    async () => {
      buildApp("basic", { ADAPTER_TYPE: "esb", ADAPTER_OUT: "build-esb" });
      buildApp("basic", { ADAPTER_TYPE: "bun", ADAPTER_OUT: "build-bun" });
      buildApp("streaming");

      cdkDeploy(ts);

      const raw = JSON.parse(readFileSync(join(infraDir, "outputs.json"), "utf8"));
      outputs = {
        EsbNodeUrl: raw[`KitOnLambdaInteg-EsbNode-${ts}`].DistributionUrl,
        BunNodeUrl: raw[`KitOnLambdaInteg-BunNode-${ts}`].DistributionUrl,
        HttpApiNodeUrl: raw[`KitOnLambdaInteg-HttpApiNode-${ts}`].DistributionUrl,
        BunBunUrl: raw[`KitOnLambdaInteg-BunBun-${ts}`].DistributionUrl,
        CspUrl: raw[`KitOnLambdaInteg-CspReporting-${ts}`].DistributionUrl,
        CspFunctionName: raw[`KitOnLambdaInteg-CspReporting-${ts}`].ReportFunctionName,
        CspTableName: raw[`KitOnLambdaInteg-CspReporting-${ts}`].ReportTableName,
        CspSiteName: raw[`KitOnLambdaInteg-CspReporting-${ts}`].ReportSiteName,
        KvsAdminFunctionName: raw[`KitOnLambdaInteg-CspReporting-${ts}`].KvsAdminFunctionName,
      };
    },
    30 * 60 * 1000,
  );

  afterAll(
    async () => {
      cdkDestroy(ts);
    },
    20 * 60 * 1000,
  );
}

function basicSuite(label: string, getUrl: () => string) {
  describeInteg(label, () => {
    test("home page renders SSR content", async () => {
      const res = await fetch(getUrl());
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/text\/html/);
      expect(await res.text()).toContain("<html");
    });

    test("API route returns JSON", async () => {
      const res = await fetch(`${getUrl()}/api/hello`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toHaveProperty("message");
      expect(body).toHaveProperty("timestamp");
    });

    test("AWS event is accessible via getAwsEvent()", async () => {
      const res = await fetch(`${getUrl()}/api/context`);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toHaveProperty("requestContext");
    });

    test("cookie header is read by the server", async () => {
      const res = await fetch(`${getUrl()}/cookies`, {
        headers: { cookie: "test=hello" },
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("hello");
    });

    test("static asset is served via CloudFront", async () => {
      const res = await fetch(`${getUrl()}/favicon.png`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toMatch(/image/);
    });

    test("custom error page is rendered for 404", async () => {
      const res = await fetch(`${getUrl()}/does-not-exist`);
      expect(res.status).toBe(404);
      expect(await res.text()).toContain("<html");
    });

    test("redirect returns 200 when followed", async () => {
      const res = await fetch(`${getUrl()}/redirect`, { redirect: "follow" });
      expect(res.status).toBe(200);
    });
  });
}

basicSuite("Config 1: esbuild + Node.js", () => outputs.EsbNodeUrl);
basicSuite("Config 2: bun bundler + Node.js", () => outputs.BunNodeUrl);
basicSuite("Config 3: bun bundler + Bun", () => outputs.BunBunUrl);
basicSuite("Config 4: HTTP API Gateway + Node.js", () => outputs.HttpApiNodeUrl);
basicSuite("Config 5: CSP reporting + Node.js", () => outputs.CspUrl);

describeInteg("Config 3: streaming-specific", () => {
  test("large payload (>6 MB) is returned without error", async () => {
    const res = await fetch(`${outputs.BunBunUrl}/api/large`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body.length).toBeGreaterThan(6 * 1024 * 1024);
  });
});

type DynamoItem = {
  pk: { S: string };
  hits: { N: string };
  directive: { S: string };
  blockedUri: { S: string };
  disposition: { S: string };
  documentPath: { S: string };
  expiresAt: { N: string };
};

function queryItem(tableName: string, key: string): DynamoItem | undefined {
  const result = awsCli([
    "dynamodb",
    "query",
    "--table-name",
    tableName,
    "--consistent-read",
    "--key-condition-expression",
    "pk = :pk",
    "--expression-attribute-values",
    JSON.stringify({ ":pk": { S: key } }),
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape of the DynamoDB query response
  return (result as { Items: Array<DynamoItem> }).Items[0];
}

describeInteg("Config 5: CSP reporting", () => {
  const documentPath = `/integ-${ts}`;
  const cspReport = JSON.stringify({
    "csp-report": {
      "document-uri": `https://example.com${documentPath}?secret=1#frag`,
      "blocked-uri": "https://evil.example.net/a.js?token=abc",
      "effective-directive": "script-src-elem",
      disposition: "enforce",
    },
  });
  const reportsJson = JSON.stringify([
    {
      type: "csp-violation",
      url: `https://example.com${documentPath}`,
      body: {
        documentURL: `https://example.com${documentPath}`,
        blockedURL: "inline",
        effectiveDirective: "style-src-elem",
        disposition: "report",
      },
    },
  ]);

  const unknownDirectiveReport = JSON.stringify({
    "csp-report": {
      "document-uri": `https://example.com${documentPath}`,
      "blocked-uri": "inline",
      "effective-directive": `made-up-directive-${ts}`,
      disposition: "enforce",
    },
  });

  function post(contentType: string, body: string, url = `${outputs.CspUrl}/_csp-report`) {
    return fetch(url, { method: "POST", headers: { "content-type": contentType }, body });
  }

  test("SSR page keeps the nonce policy and reports to the endpoint", async () => {
    const res = await fetch(outputs.CspUrl);
    expect(res.status).toBe(200);
    expect(res.headers.get("reporting-endpoints")).toBe('csp-endpoint="/_csp-report"');
    const csp = res.headers.get("content-security-policy") ?? "";
    // The policy comes from SvelteKit. CloudFront must not replace it with its header-only policy.
    expect(csp).toMatch(/script-src 'self' 'nonce-[^']+'/);
    expect(csp).toContain("report-uri /_csp-report");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).not.toMatch(/unsafe-/);
    expect(await res.text()).toMatch(/<script nonce="/);
  });

  test("prerendered page has a meta policy and the header-only policy from CloudFront", async () => {
    const res = await fetch(`${outputs.CspUrl}/prerendered.html`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const meta = /<meta http-equiv="content-security-policy" content="([^"]*)"/.exec(html);
    expect(meta).not.toBeNull();
    expect(meta?.[1]).toMatch(/script-src 'self' 'sha256-/);
    expect(meta?.[1]).not.toMatch(/unsafe-|report-uri|frame-ancestors/);
    expect(res.headers.get("reporting-endpoints")).toBe('csp-endpoint="/_csp-report"');
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'self'");
    expect(csp).toContain("report-uri /_csp-report");
    expect(csp).toContain("report-to csp-endpoint");
  });

  test("accepts application/csp-report and application/reports+json with 204", async () => {
    expect((await post("application/csp-report", cspReport)).status).toBe(204);
    expect((await post("application/csp-report", cspReport)).status).toBe(204);
    expect((await post("application/reports+json", reportsJson)).status).toBe(204);
    expect((await post("application/csp-report; charset=utf-8", cspReport)).status).toBe(204);
    expect((await post("application/csp-report", unknownDirectiveReport)).status).toBe(204);
  });

  test("rejects a wrong method, content type, malformed JSON and oversized bodies", async () => {
    const url = `${outputs.CspUrl}/_csp-report`;
    expect((await fetch(url)).status).toBe(405);
    expect((await fetch(url, { method: "PUT", body: cspReport })).status).toBe(405);
    expect((await post("application/json", cspReport)).status).toBe(415);
    expect((await post("application/csp-report", "{not json")).status).toBe(400);
    expect((await post("application/csp-report", "x".repeat(9000))).status).toBe(413);
  });

  test(
    "Function URL rejects requests without the origin token",
    async () => {
      // The handler is wrapped in protectHandler. Invoking it with a request that lacks the
      // origin token header is the same check the Function URL runs, without a network path.
      const outFile = join(tmpdir(), `csp-direct-${ts}.json`);
      awsCli([
        "lambda",
        "invoke",
        "--function-name",
        outputs.CspFunctionName,
        "--cli-binary-format",
        "raw-in-base64-out",
        "--payload",
        JSON.stringify({
          version: "2.0",
          rawPath: "/_csp-report",
          headers: { "content-type": "application/csp-report" },
          requestContext: { http: { method: "POST" } },
          body: cspReport,
          isBase64Encoded: false,
        }),
        outFile,
      ]);
      expect(JSON.parse(readFileSync(outFile, "utf8"))).toMatchObject({ statusCode: 403 });

      // A real HTTP call. Environments whose proxy blocks lambda-url.on.aws hosts cannot run this part.
      const config = awsCli([
        "lambda",
        "get-function-url-config",
        "--function-name",
        outputs.CspFunctionName,
      ]);
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape of the Lambda response
      const { FunctionUrl } = config as { FunctionUrl: string };
      try {
        const res = await fetch(FunctionUrl, {
          method: "POST",
          headers: { "content-type": "application/csp-report" },
          body: cspReport,
        });
        expect(res.status).toBe(403);
      } catch (error) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reading the error code of a failed fetch
        if ((error as { code?: string }).code !== "ERR_PROXY_TUNNEL") throw error;
      }
    },
    60 * 1000,
  );

  test("DynamoDB holds aggregated items without host, query or fragment", async () => {
    const script = queryItem(
      outputs.CspTableName,
      toKey({
        documentPath,
        directive: "script-src-elem",
        blockedUri: "https://evil.example.net",
        disposition: "enforce",
      }),
    );
    expect(script?.documentPath.S).toBe(documentPath);
    expect(script?.directive.S).toBe("script-src-elem");
    expect(script?.blockedUri.S).toBe("https://evil.example.net");
    expect(script?.disposition.S).toBe("enforce");
    // Three identical reports in this process (one with a charset suffix) increment one item.
    // The per-instance key budget does not drop repeats of a key it already holds.
    expect(Number(script?.hits.N)).toBe(3);
    expect(Number(script?.expiresAt.N)).toBeGreaterThan(Date.now() / 1000);

    const style = queryItem(
      outputs.CspTableName,
      toKey({
        documentPath,
        directive: "style-src-elem",
        blockedUri: "inline",
        disposition: "report",
      }),
    );
    expect(style?.documentPath.S).toBe(documentPath);
    expect(style?.directive.S).toBe("style-src-elem");
    expect(style?.blockedUri.S).toBe("inline");
    expect(style?.disposition.S).toBe("report");
    expect(Number(style?.hits.N)).toBe(1);
  });

  test("a directive outside the allowlist is stored as unknown", () => {
    const item = queryItem(
      outputs.CspTableName,
      toKey({
        documentPath,
        directive: "unknown",
        blockedUri: "inline",
        disposition: "enforce",
      }),
    );
    expect(item?.directive.S).toBe("unknown");
    expect(Number(item?.hits.N)).toBe(1);
  });

  test(
    "EMF metrics appear in CloudWatch",
    async () => {
      const deadline = Date.now() + 8 * 60 * 1000;
      let found = false;
      while (Date.now() < deadline && !found) {
        const result = awsCli([
          "cloudwatch",
          "list-metrics",
          "--namespace",
          "KitOnLambda/Csp",
          "--metric-name",
          "ViolationCount",
        ]);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape of the CloudWatch response
        const { Metrics } = result as {
          Metrics: Array<{ Dimensions: Array<{ Name: string; Value: string }> }>;
        };
        // Only metrics of this stack's site. Other runs in the account share the namespace.
        const own = Metrics.filter((metric) =>
          metric.Dimensions.some((d) => d.Name === "Site" && d.Value === outputs.CspSiteName),
        );
        const values = own.flatMap((metric) => metric.Dimensions.map((d) => d.Value));
        found =
          values.includes("script-src-elem") &&
          values.includes("style-src-elem") &&
          values.includes("unknown");
        if (!found) await Bun.sleep(15_000);
        // The made-up directive must never become a dimension value.
        expect(Metrics.flatMap((m) => m.Dimensions.map((d) => d.Value))).not.toContain(
          `made-up-directive-${ts}`,
        );
      }
      expect(found).toBe(true);
    },
    10 * 60 * 1000,
  );
});

const reportOnlyHeader = "content-security-policy-report-only";

async function fetchHeader(url: string): Promise<string | null> {
  const res = await fetch(url);
  await res.arrayBuffer();
  return res.headers.get(reportOnlyHeader);
}

/**
 * Polls until the header of `url` matches `present`. KeyValueStore writes reach the edge
 * locations within seconds to a few minutes.
 */
async function waitForHeader(url: string, present: boolean): Promise<string | null> {
  const deadline = Date.now() + 5 * 60 * 1000;
  let value = await fetchHeader(url);
  while ((value != null) !== present && Date.now() < deadline) {
    await Bun.sleep(5_000);
    value = await fetchHeader(url);
  }
  expect(value != null).toBe(present);
  return value;
}

function metaScriptHashes(html: string): Array<string> {
  const meta = /<meta http-equiv="content-security-policy" content="([^"]*)"/.exec(html);
  const scriptSrc = /script-src ([^;]*)/.exec(meta?.[1] ?? "");
  return scriptSrc?.[1]?.match(/sha256-[A-Za-z0-9+/=]+/g) ?? [];
}

describeInteg("CSP report-only on prerendered pages", () => {
  const stackName = () => `KitOnLambdaInteg-CspReporting-${ts}`;
  const page = () => `${outputs.CspUrl}/prerendered.html`;
  const admin = (event: Parameters<typeof kvsAdmin>[1]) =>
    kvsAdmin(outputs.KvsAdminFunctionName, event);

  test(
    "the prerendered page carries the base policy merged with its own hashes",
    async () => {
      const policy = await waitForHeader(page(), true);
      const res = await fetch(page());
      const hashes = metaScriptHashes(await res.text());

      expect(hashes.length).toBeGreaterThan(0);
      for (const hash of hashes) {
        expect(policy).toContain(`'${hash}'`);
      }
      expect(policy).toContain("default-src 'self'");
      expect(policy).toMatch(/script-src 'self' 'sha256-/);
      expect(policy).toContain("object-src 'none'");
      expect(policy).toContain("frame-ancestors 'self'");
      expect(policy).toContain("report-uri /_csp-report");
      // The enforcing policy of the response headers policy and the meta tag stay.
      expect(res.headers.get("content-security-policy")).toContain("report-uri /_csp-report");
    },
    6 * 60 * 1000,
  );

  test("other responses carry no report-only header", async () => {
    expect(await fetchHeader(outputs.CspUrl)).toBeNull();
    expect(await fetchHeader(`${outputs.CspUrl}/favicon.png`)).toBeNull();
    expect(await fetchHeader(`${outputs.CspUrl}/api/hello`)).toBeNull();
    const report = await fetch(`${outputs.CspUrl}/_csp-report`, { method: "POST" });
    expect(report.headers.get(reportOnlyHeader)).toBeNull();
  });

  test(
    "__flag switches the header off and on",
    async () => {
      expect(admin({ op: "list" }).__flag).toBe("on");

      admin({ op: "put", key: "__flag", value: "off" });
      await waitForHeader(page(), false);

      admin({ op: "put", key: "__flag", value: "on" });
      await waitForHeader(page(), true);
    },
    12 * 60 * 1000,
  );

  test(
    "__allow limits the pages that get the header",
    async () => {
      admin({ op: "put", key: "__allow", value: JSON.stringify(["/no-such-prefix/"]) });
      await waitForHeader(page(), false);

      admin({ op: "put", key: "__allow", value: JSON.stringify(["/prerendered"]) });
      await waitForHeader(page(), true);

      admin({ op: "delete", key: "__allow" });
      await waitForHeader(page(), true);
    },
    12 * 60 * 1000,
  );

  test("a report-only violation report is accepted and stored", async () => {
    const documentPath = `/report-only-${ts}`;
    const res = await fetch(`${outputs.CspUrl}/_csp-report`, {
      method: "POST",
      headers: { "content-type": "application/csp-report" },
      body: JSON.stringify({
        "csp-report": {
          "document-uri": `https://example.com${documentPath}`,
          "blocked-uri": "https://evil.example.net/x.js",
          "effective-directive": "script-src-elem",
          "violated-directive": "script-src-elem",
          disposition: "report",
        },
      }),
    });
    expect(res.status).toBe(204);

    const item = queryItem(
      outputs.CspTableName,
      toKey({
        documentPath,
        directive: "script-src-elem",
        blockedUri: "https://evil.example.net",
        disposition: "report",
      }),
    );
    expect(item?.disposition.S).toBe("report");
    expect(Number(item?.hits.N)).toBe(1);
  });

  test(
    "a second deployment adds the new page, keeps the previous build and keeps the operator flag",
    async () => {
      const routes = join(examplesDir, "basic/src/routes");
      const from = join(routes, "prerendered");
      const to = join(routes, "prerendered-two");
      if (existsSync(to)) throw new Error(`${to} exists`);

      // An operator turned the report-only header off. A deployment must not turn it back on.
      admin({ op: "put", key: "__flag", value: "off" });

      renameSync(from, to);
      try {
        buildApp("basic", { ADAPTER_TYPE: "bun", ADAPTER_OUT: "build-bun" });
        cdkDeploy(ts, [stackName()]);
      } finally {
        renameSync(to, from);
      }

      const keys = admin({ op: "list" });
      expect(keys["/prerendered-two.html"]).toMatch(/^sha256-/);
      // Entry of the previous build, kept until the next deployment.
      expect(keys["/prerendered.html"]).toMatch(/^sha256-/);
      expect(keys.__flag).toBe("off");
      expect(keys.__base).toContain("report-uri /_csp-report");

      const newPage = `${outputs.CspUrl}/prerendered-two.html`;
      await waitForHeader(newPage, false);
      admin({ op: "put", key: "__flag", value: "on" });
      const policy = await waitForHeader(newPage, true);
      const html = await (await fetch(newPage)).text();
      const hashes = metaScriptHashes(html);
      expect(hashes.length).toBeGreaterThan(0);
      for (const hash of hashes) {
        expect(policy).toContain(`'${hash}'`);
      }
    },
    40 * 60 * 1000,
  );
});
