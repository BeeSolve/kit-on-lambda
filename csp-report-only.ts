import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

export interface ReportOnlyOptions {
  /**
   * Base directives in the SvelteKit spelling. It must contain `script-src` and `style-src`, for example
   * `{ "default-src": ["self"], "script-src": ["self"], "style-src": ["self"] }`.
   * Keyword sources (`self`, `none`, ...) are quoted automatically.
   */
  directives: Record<string, Array<string>>;
  reportUri?: string;
  reportTo?: string;
}

interface Log {
  warn(message: string): void;
}

const maxKeyBytes = 512;
const maxValueBytes = 1000;
// The store holds the keys of two builds, so one build should stay below half of the 5 MB limit.
const maxFileBytes = 2.5 * 1024 * 1024;

const metaPattern = /<meta\b(?:"[^"]*"|'[^']*'|[^'">])*>/gi;
const attributePattern = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const hashPattern = /^'(sha(?:256|384|512)-[A-Za-z0-9+/_-]+={0,2})'$/;
const keywordSources = new Set([
  "self",
  "none",
  "unsafe-inline",
  "unsafe-eval",
  "unsafe-hashes",
  "strict-dynamic",
  "report-sample",
  "wasm-unsafe-eval",
  "inline-speculation-rules",
]);
const entities: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function decodeEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : +name.slice(1);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return entities[name.toLowerCase()] ?? match;
  });
}

function cspFromHtml(html: string): string | undefined {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const [tag] of withoutComments.matchAll(metaPattern)) {
    const attributes = new Map<string, string>();
    for (const [, name, double, single, bare] of tag.slice(5).matchAll(attributePattern)) {
      attributes.set(name.toLowerCase(), double ?? single ?? bare ?? "");
    }
    if (attributes.get("http-equiv")?.toLowerCase() === "content-security-policy") {
      return decodeEntities(attributes.get("content") ?? "");
    }
  }
  return undefined;
}

function hashesOf(policy: string, directive: string): Array<string> {
  const hashes: Array<string> = [];
  for (const part of policy.split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name?.toLowerCase() !== directive) continue;
    for (const source of sources) {
      const hash = hashPattern.exec(source)?.[1];
      if (hash && !hashes.includes(hash)) hashes.push(hash);
    }
  }
  return hashes;
}

function htmlFiles(directory: string): Array<string> {
  const files: Array<string> = [];
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".html")) {
      files.push(join(entry.parentPath, entry.name));
    }
  }
  return files.sort();
}

/**
 * Reads the CSP `<meta>` tag of every prerendered `.html` file in `directory` and returns a map
 * from request path (`encodeURI("/" + relative path)`) to `"<script hashes>|<style hashes>"`,
 * hashes space separated and without quotes.
 */
export function extractPrerenderedHashes(props: {
  directory: string;
  log: Log;
}): Record<string, string> {
  const { directory, log } = props;
  const pages: Record<string, string> = {};

  for (const file of htmlFiles(directory)) {
    const policy = cspFromHtml(readFileSync(file, "utf8"));
    if (policy === undefined) continue;

    const key = encodeURI("/" + relative(directory, file).split(sep).join("/"));
    const value = `${hashesOf(policy, "script-src").join(" ")}|${hashesOf(policy, "style-src").join(" ")}`;

    if (Buffer.byteLength(key) > maxKeyBytes || Buffer.byteLength(value) > maxValueBytes) {
      log.warn(
        `Skipping CSP report-only entry for ${key}: key or hashes exceed the CloudFront KeyValueStore limits (${maxKeyBytes} and ${maxValueBytes} bytes)`,
      );
      continue;
    }
    pages[key] = value;
  }

  return Object.fromEntries(Object.entries(pages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function assertSafe(props: { value: string; what: string; allowSpace?: boolean }) {
  const { value, what, allowSpace } = props;
  const forbidden = allowSpace ? /[;,"'\r\n\0]/ : /[;,"'\s\0]/;
  if (value.length === 0 || forbidden.test(value)) {
    throw new Error(
      `Invalid ${what} "${value}" in csp.prerenderedReportOnly: it must be non-empty and must not contain ";", ",", quotes, whitespace or newlines`,
    );
  }
}

/**
 * Builds the base policy string, for example `default-src 'self'; report-uri /_csp-report`.
 */
export function buildReportOnlyBase(props: ReportOnlyOptions): string {
  const { directives, reportUri, reportTo } = props;
  const parts: Array<string> = [];

  for (const required of ["script-src", "style-src"]) {
    if (!(required in directives)) {
      throw new Error(
        `csp.prerenderedReportOnly.directives must contain "${required}". The adapter adds page hashes to it, and a directive made of hashes only would replace the "default-src" fallback and report same-origin files as violations`,
      );
    }
  }

  for (const [name, sources] of Object.entries(directives)) {
    assertSafe({ value: name, what: "directive name" });
    if (name === "report-uri" || name === "report-to") {
      throw new Error(`Use the reportUri and reportTo options instead of the "${name}" directive`);
    }
    const rendered = sources.map((source) => {
      assertSafe({ value: source, what: `source for ${name}` });
      return keywordSources.has(source) ? `'${source}'` : source;
    });
    parts.push([name, ...rendered].join(" "));
  }
  if (reportUri !== undefined) {
    assertSafe({ value: reportUri, what: "reportUri" });
    parts.push(`report-uri ${reportUri}`);
  }
  if (reportTo !== undefined) {
    assertSafe({ value: reportTo, what: "reportTo" });
    parts.push(`report-to ${reportTo}`);
  }

  return parts.join("; ");
}

/**
 * Writes `${out}/csp-report-only.json` as `{ version: 1, base, pages }`. `directory` is the
 * prerendered root (`${out}/prerendered`), so a `paths.base` becomes part of the key.
 */
export function writeReportOnlyMap(props: {
  out: string;
  directory: string;
  options: ReportOnlyOptions;
  log: Log;
}): void {
  const { out, directory, options, log } = props;
  const base = buildReportOnlyBase(options);
  const pages = extractPrerenderedHashes({ directory, log });
  const json = JSON.stringify({ version: 1, base, pages }, null, 2) + "\n";

  if (Buffer.byteLength(json) > maxFileBytes) {
    log.warn(
      `csp-report-only.json is ${Buffer.byteLength(json)} bytes, above 2.5 MB. The store holds two builds and is limited to 5 MB, so a deployment may fail`,
    );
  }

  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "csp-report-only.json"), json);
}
