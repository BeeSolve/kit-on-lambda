import { describe, expect, it } from "bun:test";
import process from "node:process";

import type { UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import type { APIGatewayProxyEventV2 } from "aws-lambda";

import type { Violation } from "../files/csp-report/handler.js";

process.env.ORIGIN_TOKEN = "test-origin-token";

const {
  createHandler,
  dynamoStore,
  knownDirectives,
  toBlockedUri,
  toDirective,
  toDocumentPath,
  toKey,
} = await import("../files/csp-report/handler.js");

const now = Date.UTC(2026, 0, 1, 12, 0, 0);

type Stored = { key: string; violation: Violation; now: number; expiresAt: number };

function setup(
  config: {
    maxBodyBytes?: number;
    maxKeysPerMinute?: number;
    maxWritesPerMinute?: number;
    site?: string;
    now?: () => number;
  } = {},
) {
  const { now: clock = () => now, ...rest } = config;
  const stored: Array<Stored> = [];
  const lines: Array<string> = [];
  const handle = createHandler({
    config: {
      maxBodyBytes: 8192,
      ttlSeconds: 3600,
      maxKeysPerMinute: 60,
      maxWritesPerMinute: 300,
      site: "test-site",
      ...rest,
    },
    store: async (item) => {
      stored.push(item);
    },
    now: clock,
    log: (line) => lines.push(line),
  });
  return { handle, stored, lines };
}

function event(props: {
  body?: string;
  contentType?: string;
  method?: string;
  headers?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/_csp-report",
    rawQueryString: "",
    headers: {
      ...(props.contentType != null ? { "content-type": props.contentType } : {}),
      ...props.headers,
    },
    body: props.body,
    isBase64Encoded: false,
    requestContext: {
      accountId: "",
      apiId: "",
      domainName: "",
      domainPrefix: "",
      http: {
        method: props.method ?? "POST",
        path: "/_csp-report",
        protocol: "HTTP/1.1",
        sourceIp: "",
        userAgent: "",
      },
      requestId: "",
      routeKey: "$default",
      stage: "$default",
      time: "",
      timeEpoch: 0,
    },
  };
}

const legacy = (report: Record<string, string>) =>
  JSON.stringify({
    "csp-report": { "document-uri": "https://example.com/shop?id=1#top", ...report },
  });

const modern = (body: Record<string, string>) =>
  JSON.stringify([
    {
      type: "csp-violation",
      url: "https://example.com/shop?id=1",
      body: { documentURL: "https://example.com/shop?id=1", ...body },
    },
  ]);

describe("csp report handler", () => {
  it("aggregates a legacy report-uri payload and emits one EMF line", async () => {
    const { handle, stored, lines } = setup();

    const response = await handle(
      event({
        contentType: "application/csp-report",
        body: legacy({
          "effective-directive": "script-src-elem",
          "blocked-uri": "https://evil.example/a.js?token=secret",
          disposition: "enforce",
        }),
      }),
    );

    expect(response.statusCode).toBe(204);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.violation).toEqual({
      documentPath: "/shop",
      directive: "script-src-elem",
      blockedUri: "https://evil.example",
      disposition: "enforce",
    });
    expect(stored[0]?.expiresAt).toBe(now / 1000 + 3600);
    expect(lines).toHaveLength(1);
    const emf = JSON.parse(lines[0] ?? "");
    expect(emf._aws.CloudWatchMetrics[0].Namespace).toBe("KitOnLambda/Csp");
    expect(emf._aws.CloudWatchMetrics[0].Dimensions).toEqual([
      ["Site", "Directive", "Disposition"],
    ]);
    expect(emf.Site).toBe("test-site");
    expect(emf.ViolationCount).toBe(1);
    expect(lines[0]).not.toContain("token");
    expect(lines[0]).not.toContain("id=1");
  });

  it("aggregates a reports+json payload and emits one EMF line", async () => {
    const { handle, stored, lines } = setup();

    const response = await handle(
      event({
        contentType: "application/reports+json; charset=utf-8",
        body: modern({
          effectiveDirective: "img-src",
          blockedURL: "inline",
          disposition: "report",
        }),
      }),
    );

    expect(response.statusCode).toBe(204);
    expect(stored).toHaveLength(1);
    expect(stored[0]?.violation).toEqual({
      documentPath: "/shop",
      directive: "img-src",
      blockedUri: "inline",
      disposition: "report",
    });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "").Disposition).toBe("report");
  });

  it("uses the same key for the same violation and different keys otherwise", () => {
    const base: Violation = {
      documentPath: "/a",
      directive: "img-src",
      blockedUri: "inline",
      disposition: "enforce",
    };

    expect(toKey(base)).toBe(toKey({ ...base }));
    expect(toKey(base)).toHaveLength(32);
    expect(toKey(base)).not.toBe(toKey({ ...base, documentPath: "/b" }));
    expect(toKey(base)).not.toBe(toKey({ ...base, disposition: "report" }));
  });

  it("ignores browser extension reports without storing them", async () => {
    const { handle, stored, lines } = setup();

    for (const blocked of [
      "chrome-extension://abc/script.js",
      "moz-extension://abc/script.js",
      "safari-extension://abc/script.js",
    ]) {
      const response = await handle(
        event({
          contentType: "application/csp-report",
          body: legacy({ "effective-directive": "script-src", "blocked-uri": blocked }),
        }),
      );
      expect(response.statusCode).toBe(204);
    }
    await handle(
      event({
        contentType: "application/reports+json",
        body: modern({
          effectiveDirective: "script-src",
          blockedURL: "inline",
          sourceFile: "chrome-extension://abc/content.js",
        }),
      }),
    );

    expect(stored).toHaveLength(0);
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[0] ?? "").IgnoredCount).toBe(1);
  });

  it("returns 413 without storing when the body is too large", async () => {
    const { handle, stored } = setup({ maxBodyBytes: 100 });

    const response = await handle(
      event({
        contentType: "application/csp-report",
        body: legacy({ "effective-directive": "script-src", "blocked-uri": "x".repeat(200) }),
      }),
    );
    const declared = await handle(
      event({
        contentType: "application/csp-report",
        body: "{}",
        headers: { "content-length": "101" },
      }),
    );

    expect(response.statusCode).toBe(413);
    expect(declared.statusCode).toBe(413);
    expect(stored).toHaveLength(0);
  });

  it("rejects other methods, content types and malformed bodies", async () => {
    const { handle, stored, lines } = setup();

    const get = await handle(event({ method: "GET" }));
    const text = await handle(event({ contentType: "text/plain", body: "{}" }));
    const noType = await handle(event({ body: "{}" }));
    const invalid = await handle(event({ contentType: "application/csp-report", body: "nope" }));
    const wrongShape = await handle(event({ contentType: "application/csp-report", body: "[]" }));

    expect(get.statusCode).toBe(405);
    expect(get.headers).toEqual({ allow: "POST" });
    expect(text.statusCode).toBe(415);
    expect(noType.statusCode).toBe(415);
    expect(invalid.statusCode).toBe(400);
    expect(wrongShape.statusCode).toBe(400);
    expect(stored).toHaveLength(0);
    expect(lines).toHaveLength(5);
  });

  it("stops writing after the per minute key budget but still counts known keys", async () => {
    const { handle, stored } = setup({ maxKeysPerMinute: 1 });
    const post = (directive: string) =>
      handle(
        event({
          contentType: "application/csp-report",
          body: legacy({ "effective-directive": directive, "blocked-uri": "inline" }),
        }),
      );

    await post("img-src");
    await post("font-src");
    await post("img-src");

    expect(stored.map((item) => item.violation.directive)).toEqual(["img-src", "img-src"]);
  });

  it("caps total writes per minute even for one repeated key and resets next minute", async () => {
    let time = now;
    const { handle, stored, lines } = setup({ maxWritesPerMinute: 3, now: () => time });
    const post = () =>
      handle(
        event({
          contentType: "application/csp-report",
          body: legacy({ "effective-directive": "img-src", "blocked-uri": "inline" }),
        }),
      );

    const statuses = [];
    for (let i = 0; i < 5; i += 1) statuses.push((await post()).statusCode);

    expect(statuses).toEqual([204, 204, 204, 204, 204]);
    expect(stored).toHaveLength(3);
    const rejected = lines.map((line) => JSON.parse(line)).filter((line) => line.RejectedCount);
    expect(rejected).toHaveLength(2);
    expect(rejected[0]._aws.CloudWatchMetrics[0].Dimensions).toEqual([["Site"]]);

    time += 60_000;
    await post();
    expect(stored).toHaveLength(4);
  });

  it("counts several dropped reports of one request in one metric line", async () => {
    const { handle, stored, lines } = setup({ maxWritesPerMinute: 1 });
    const report = (directive: string) => ({
      type: "csp-violation",
      url: "https://example.com/",
      body: { effectiveDirective: directive, blockedURL: "inline" },
    });

    await handle(
      event({
        contentType: "application/reports+json",
        body: JSON.stringify([report("img-src"), report("font-src"), report("style-src")]),
      }),
    );

    expect(stored).toHaveLength(1);
    const rejected = lines.map((line) => JSON.parse(line)).filter((line) => line.RejectedCount);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].RejectedCount).toBe(2);
  });

  it("maps directives outside the allowlist to unknown so metric dimensions stay bounded", async () => {
    const { handle, stored, lines } = setup();

    for (const directive of [
      "made-up-src",
      "x".repeat(30),
      "script-src-elemx",
      "Script-Src",
      "a b",
    ]) {
      await handle(
        event({
          contentType: "application/csp-report",
          body: legacy({ "effective-directive": directive, "blocked-uri": "inline" }),
        }),
      );
    }

    expect(stored.map((item) => item.violation.directive)).toEqual([
      "unknown",
      "unknown",
      "unknown",
      "script-src",
      "unknown",
    ]);
    const directives = lines.map((line) => JSON.parse(line).Directive);
    expect(new Set(directives)).toEqual(new Set(["unknown", "script-src"]));
  });

  it("toDirective keeps real directives and normalizes the violated-directive form", () => {
    for (const name of knownDirectives) expect(toDirective(name)).toBe(name);
    expect(toDirective("script-src-elem 'self' https:")).toBe("script-src-elem");
    expect(toDirective(undefined)).toBe("unknown");
    expect(toDirective("")).toBe("unknown");
    expect(knownDirectives.has("unknown")).toBe(false);
  });

  it("returns 500 when the store fails", async () => {
    const handle = createHandler({
      config: {
        maxBodyBytes: 8192,
        ttlSeconds: 1,
        maxKeysPerMinute: 60,
        maxWritesPerMinute: 300,
        site: "s",
      },
      store: async () => {
        throw new Error("boom");
      },
      now: () => now,
      log: () => {},
    });

    const response = await handle(
      event({
        contentType: "application/csp-report",
        body: legacy({ "effective-directive": "img-src", "blocked-uri": "inline" }),
      }),
    );

    expect(response.statusCode).toBe(500);
  });
});

describe("normalization", () => {
  it("reduces document paths and blocked URIs", () => {
    expect(toDocumentPath("https://example.com/a/b?x=1#y")).toBe("/a/b");
    expect(toDocumentPath("not a url")).toBe("unknown");
    expect(toDocumentPath(undefined)).toBe("unknown");
    expect(toBlockedUri("")).toBe("inline");
    expect(toBlockedUri("eval")).toBe("eval");
    expect(toBlockedUri("data:image/png;base64,AAAA")).toBe("data");
    expect(toBlockedUri("blob:https://example.com/uuid")).toBe("https://example.com");
    expect(toBlockedUri("https://cdn.example.com:8443/x.js?a=b")).toBe(
      "https://cdn.example.com:8443",
    );
    expect(toBlockedUri("weird")).toBe("other");
  });
});

describe("dynamoStore", () => {
  it("builds an UpdateItem that increments the counter and sets the TTL", async () => {
    const sent: Array<UpdateItemCommand> = [];
    const store = dynamoStore({
      tableName: "Table",
      send: async (command) => {
        sent.push(command);
      },
    });

    await store({
      key: "abc",
      now,
      expiresAt: 123,
      violation: {
        documentPath: "/a",
        directive: "img-src",
        blockedUri: "inline",
        disposition: "enforce",
      },
    });

    const input = sent[0]?.input;
    expect(input?.TableName).toBe("Table");
    expect(input?.Key).toEqual({ pk: { S: "abc" } });
    expect(input?.UpdateExpression).toStartWith("ADD hits :one");
    expect(input?.UpdateExpression).toContain("expiresAt = :expiresAt");
    expect(input?.ExpressionAttributeValues?.[":expiresAt"]).toEqual({ N: "123" });
  });
});
