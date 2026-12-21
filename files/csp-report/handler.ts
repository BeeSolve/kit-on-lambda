import { createHash } from "node:crypto";
import process from "node:process";

import { DynamoDBClient, UpdateItemCommand } from "@aws-sdk/client-dynamodb";
import { protectHandler } from "@beesolve/lambda-function-url-protection/runtime";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

/**
 * Receives Content Security Policy violation reports (`report-uri` and `report-to`),
 * drops noise, and aggregates the rest in DynamoDB. Emits CloudWatch EMF metrics.
 *
 * Only paths (no host, query or fragment) and reduced blocked origins are stored or logged.
 */

export type Disposition = "enforce" | "report";

export type Violation = {
  documentPath: string;
  directive: string;
  blockedUri: string;
  disposition: Disposition;
};

export type ParsedReports = {
  violations: Array<Violation>;
  ignored: number;
};

export type HandlerConfig = {
  /**
   * @default 8192
   */
  maxBodyBytes: number;
  /**
   * Seconds until an aggregated item expires, counted from its last update.
   */
  ttlSeconds: number;
  /**
   * Maximum number of distinct violation keys written per minute by one Lambda instance.
   *
   * @default 60
   */
  maxKeysPerMinute: number;
  /**
   * Maximum number of store writes per minute by one Lambda instance, counting repeats of the
   * same key. Reports over the cap are accepted with 204 and counted as rejected.
   *
   * @default 300
   */
  maxWritesPerMinute: number;
  /**
   * Fixed value of the `Site` metric dimension. Comes from the construct, never from a request.
   */
  site: string;
};

export type Store = (props: {
  key: string;
  violation: Violation;
  now: number;
  expiresAt: number;
}) => Promise<void>;

export type Dependencies = {
  config: HandlerConfig;
  store: Store;
  now: () => number;
  log: (line: string) => void;
};

const maxReportsPerRequest = 20;
const maxPathLength = 200;
const namespace = "KitOnLambda/Csp";
const extensionSchemes = new Set([
  "chrome-extension:",
  "moz-extension:",
  "safari-extension:",
  "safari-web-extension:",
  "ms-browser-extension:",
  "webkit-masked-url:",
]);
const keywordBlockedUris = new Set([
  "inline",
  "eval",
  "wasm-eval",
  "self",
  "trusted-types-policy",
  "trusted-types-sink",
]);

function emptyResponse(statusCode: number, headers?: Record<string, string>) {
  return { statusCode, headers } satisfies APIGatewayProxyStructuredResultV2;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function isExtensionUrl(value: string | undefined): boolean {
  if (value == null || value === "") return false;
  const url = parseUrl(value);
  if (url != null) return extensionSchemes.has(url.protocol);
  // Browsers sometimes send a bare scheme such as `chrome-extension` as the blocked URI.
  return extensionSchemes.has(`${value}:`);
}

/**
 * Path of the document without host, query string and fragment.
 */
export function toDocumentPath(value: string | undefined): string {
  if (value == null || value === "") return "unknown";
  const url = parseUrl(value);
  if (url == null) return "unknown";
  if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
  return url.pathname.slice(0, maxPathLength);
}

/**
 * Reduces a blocked URI to an origin, a CSP keyword, or `data`/`blob`/`other`.
 */
export function toBlockedUri(value: string | undefined): string {
  if (value == null || value === "" || value === "inline") return "inline";
  if (keywordBlockedUris.has(value)) return value;
  const url = parseUrl(value);
  if (url == null) {
    return value === "data" || value === "blob" || value === "filesystem" ? value : "other";
  }
  if (url.protocol === "data:") return "data";
  if (url.protocol === "blob:" || url.protocol === "filesystem:") {
    const inner = parseUrl(url.pathname);
    return inner?.origin != null && inner.origin !== "null"
      ? inner.origin
      : url.protocol.slice(0, -1);
  }
  if (
    url.protocol === "http:" ||
    url.protocol === "https:" ||
    url.protocol === "ws:" ||
    url.protocol === "wss:"
  ) {
    return url.origin;
  }
  return "other";
}

/**
 * CSP directive names a browser can report. The directive becomes a CloudWatch metric
 * dimension, so anything else maps to `unknown` to keep the number of metrics bounded.
 */
export const knownDirectives: ReadonlySet<string> = new Set([
  "default-src",
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "media-src",
  "object-src",
  "frame-src",
  "child-src",
  "worker-src",
  "manifest-src",
  "prefetch-src",
  "base-uri",
  "form-action",
  "frame-ancestors",
  "navigate-to",
  "require-trusted-types-for",
  "trusted-types",
  "sandbox",
  "upgrade-insecure-requests",
  "block-all-mixed-content",
  "plugin-types",
  "report-uri",
  "report-to",
  "referrer",
]);

export function toDirective(value: string | undefined): string {
  const first = value?.trim().split(/\s+/)[0]?.toLowerCase();
  return first != null && knownDirectives.has(first) ? first : "unknown";
}

function toDisposition(value: string | undefined): Disposition {
  return value === "report" ? "report" : "enforce";
}

type RawReport = {
  documentUri?: string;
  blockedUri?: string;
  directive?: string;
  sourceFile?: string;
  disposition?: string;
};

function collect(raw: Array<RawReport>): ParsedReports {
  const violations: Array<Violation> = [];
  let ignored = 0;
  for (const report of raw.slice(0, maxReportsPerRequest)) {
    if (isExtensionUrl(report.blockedUri) || isExtensionUrl(report.sourceFile)) {
      ignored += 1;
      continue;
    }
    violations.push({
      documentPath: toDocumentPath(report.documentUri),
      directive: toDirective(report.directive),
      blockedUri: toBlockedUri(report.blockedUri),
      disposition: toDisposition(report.disposition),
    });
  }
  return { violations, ignored };
}

/**
 * Parses `application/csp-report` (`report-uri`) or `application/reports+json` (`report-to`).
 * Returns `undefined` when the body is not a valid report payload.
 */
export function parseReports(props: {
  contentType: string;
  body: string;
}): ParsedReports | undefined {
  let json: unknown;
  try {
    json = JSON.parse(props.body);
  } catch {
    return undefined;
  }

  if (props.contentType === "application/csp-report") {
    if (!isRecord(json) || !isRecord(json["csp-report"])) return undefined;
    const report = json["csp-report"];
    return collect([
      {
        documentUri: asString(report["document-uri"]),
        blockedUri: asString(report["blocked-uri"]),
        directive:
          asString(report["effective-directive"]) ?? asString(report["violated-directive"]),
        sourceFile: asString(report["source-file"]),
        disposition: asString(report["disposition"]),
      },
    ]);
  }

  if (!Array.isArray(json)) return undefined;
  const raw: Array<RawReport> = [];
  for (const entry of json) {
    if (!isRecord(entry) || entry["type"] !== "csp-violation" || !isRecord(entry["body"])) continue;
    const body = entry["body"];
    raw.push({
      documentUri: asString(body["documentURL"]) ?? asString(entry["url"]),
      blockedUri: asString(body["blockedURL"]),
      directive: asString(body["effectiveDirective"]) ?? asString(body["violatedDirective"]),
      sourceFile: asString(body["sourceFile"]),
      disposition: asString(body["disposition"]),
    });
  }
  return collect(raw);
}

/**
 * Stable, bounded DynamoDB key for a violation.
 */
export function toKey(violation: Violation): string {
  return createHash("sha256")
    .update(
      [
        violation.documentPath,
        violation.directive,
        violation.blockedUri,
        violation.disposition,
      ].join("\u0000"),
    )
    .digest("hex")
    .slice(0, 32);
}

function emf(props: {
  now: number;
  metrics: Record<string, number>;
  site: string;
  dimensions?: Record<string, string>;
  properties?: Record<string, string>;
}): string {
  const dimensions = { Site: props.site, ...props.dimensions };
  return JSON.stringify({
    _aws: {
      Timestamp: props.now,
      CloudWatchMetrics: [
        {
          Namespace: namespace,
          Dimensions: [Object.keys(dimensions)],
          Metrics: Object.keys(props.metrics).map((name) => ({ Name: name, Unit: "Count" })),
        },
      ],
    },
    ...dimensions,
    ...props.properties,
    ...props.metrics,
  });
}

function decodeBody(event: APIGatewayProxyEventV2): Buffer {
  const body = event.body ?? "";
  return Buffer.from(body, event.isBase64Encoded ? "base64" : "utf8");
}

/**
 * Creates the request handler. Dependencies are injected so it can be tested without AWS.
 */
export function createHandler(deps: Dependencies) {
  let windowStart = 0;
  let windowKeys = new Set<string>();
  let windowWrites = 0;
  const { site } = deps.config;

  function reject(statusCode: number, headers?: Record<string, string>) {
    deps.log(emf({ now: deps.now(), site, metrics: { RejectedCount: 1 } }));
    return emptyResponse(statusCode, headers);
  }

  /**
   * Limits distinct keys and total writes per minute. Counts the write when it allows it.
   */
  function withinBudget(key: string, now: number): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== windowStart) {
      windowStart = minute;
      windowKeys = new Set();
      windowWrites = 0;
    }
    if (windowWrites >= deps.config.maxWritesPerMinute) return false;
    if (!windowKeys.has(key)) {
      if (windowKeys.size >= deps.config.maxKeysPerMinute) return false;
      windowKeys.add(key);
    }
    windowWrites += 1;
    return true;
  }

  return async function handle(
    event: APIGatewayProxyEventV2,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    // CloudFront can only allow all methods on a behavior that accepts POST.
    if (event.requestContext.http.method !== "POST") {
      return reject(405, { allow: "POST" });
    }

    const contentType = (event.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/csp-report" && contentType !== "application/reports+json") {
      return reject(415);
    }

    const declaredLength = Number(event.headers["content-length"] ?? 0);
    if (declaredLength > deps.config.maxBodyBytes) return reject(413);
    const body = decodeBody(event);
    if (body.length > deps.config.maxBodyBytes) return reject(413);

    const parsed = parseReports({ contentType, body: body.toString("utf8") });
    if (parsed == null) return reject(400);

    const now = deps.now();
    if (parsed.ignored > 0) {
      deps.log(emf({ now, site, metrics: { IgnoredCount: parsed.ignored } }));
    }

    let dropped = 0;
    for (const violation of parsed.violations) {
      const key = toKey(violation);
      if (!withinBudget(key, now)) {
        dropped += 1;
        continue;
      }
      try {
        await deps.store({
          key,
          violation,
          now,
          expiresAt: Math.floor(now / 1000) + deps.config.ttlSeconds,
        });
      } catch (error) {
        deps.log(JSON.stringify({ level: "ERROR", message: "store failed", error: String(error) }));
        return emptyResponse(500);
      }
      deps.log(
        emf({
          now,
          site,
          metrics: { ViolationCount: 1 },
          dimensions: { Directive: violation.directive, Disposition: violation.disposition },
          properties: { documentPath: violation.documentPath, blockedUri: violation.blockedUri },
        }),
      );
    }

    if (dropped > 0) {
      deps.log(emf({ now, site, metrics: { RejectedCount: dropped } }));
    }
    return emptyResponse(204);
  };
}

/**
 * DynamoDB aggregation: one item per key with a hit counter and a refreshed TTL.
 */
export function dynamoStore(props: {
  tableName: string;
  send: (command: UpdateItemCommand) => Promise<unknown>;
}): Store {
  return async ({ key, violation, now, expiresAt }) => {
    await props.send(
      new UpdateItemCommand({
        TableName: props.tableName,
        Key: { pk: { S: key } },
        UpdateExpression:
          "ADD hits :one SET firstSeen = if_not_exists(firstSeen, :now), lastSeen = :now, expiresAt = :expiresAt, documentPath = :documentPath, directive = :directive, blockedUri = :blockedUri, disposition = :disposition",
        ExpressionAttributeValues: {
          ":one": { N: "1" },
          ":now": { N: String(now) },
          ":expiresAt": { N: String(expiresAt) },
          ":documentPath": { S: violation.documentPath },
          ":directive": { S: violation.directive },
          ":blockedUri": { S: violation.blockedUri },
          ":disposition": { S: violation.disposition },
        },
      }),
    );
  };
}

function numberFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function createDefaultHandler() {
  const client = new DynamoDBClient({});
  return createHandler({
    config: {
      maxBodyBytes: numberFromEnv("MAX_BODY_BYTES", 8192),
      ttlSeconds: numberFromEnv("TTL_SECONDS", 30 * 24 * 60 * 60),
      maxKeysPerMinute: numberFromEnv("MAX_KEYS_PER_MINUTE", 60),
      maxWritesPerMinute: numberFromEnv("MAX_WRITES_PER_MINUTE", 300),
      site: process.env["SITE_NAME"] || "default",
    },
    store: dynamoStore({
      tableName: process.env["TABLE_NAME"] ?? "",
      send: (command) => client.send(command),
    }),
    now: Date.now,
    log: (line) => process.stdout.write(`${line}\n`),
  });
}

const defaultHandler = createDefaultHandler();

export const handler = protectHandler(
  async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> =>
    defaultHandler(event),
);
