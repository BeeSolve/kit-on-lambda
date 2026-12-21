import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  buildReportOnlyBase,
  extractPrerenderedHashes,
  writeReportOnlyMap,
} from "../csp-report-only.js";

const meta = (content: string) =>
  `<!doctype html><html><head><meta http-equiv="content-security-policy" content="${content}"></head><body></body></html>`;

let root: string;
let warnings: Array<string>;
const log = { warn: (message: string) => warnings.push(message) };

function write(path: string, content: string) {
  const file = join(root, "prerendered", path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "csp-report-only-"));
  warnings = [];
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("extractPrerenderedHashes", () => {
  test("maps files to request paths with script and style hashes", () => {
    write(
      "index.html",
      meta(
        "script-src &#39;self&#39; &#39;sha256-AAA=&#39;; style-src &#39;self&#39; &#39;sha256-SSS=&#39;",
      ),
    );
    write("about.html", meta("script-src 'self' 'sha256-BBB=' 'sha384-CCC='; style-src 'self'"));
    write("docs/index.html", meta("script-src 'sha512-DDD=' 'self'"));
    write("a/b/c d.html", meta("script-src 'sha256-EEE='"));

    expect(extractPrerenderedHashes({ directory: join(root, "prerendered"), log })).toEqual({
      "/a/b/c%20d.html": "sha256-EEE=|",
      "/about.html": "sha256-BBB= sha384-CCC=|",
      "/docs/index.html": "sha512-DDD=|",
      "/index.html": "sha256-AAA=|sha256-SSS=",
    });
    expect(warnings).toEqual([]);
  });

  test("tolerates single-quoted attributes", () => {
    write(
      "x.html",
      `<meta http-equiv='content-security-policy' content='script-src "x" &quot;y&quot; &apos;sha256-ZZZ=&apos;'>`,
    );
    expect(extractPrerenderedHashes({ directory: join(root, "prerendered"), log })).toEqual({
      "/x.html": "sha256-ZZZ=|",
    });
  });

  test("ignores precompressed files and pages without the tag", () => {
    write("index.html", meta("script-src 'sha256-AAA='"));
    write("index.html.br", "garbage");
    write("index.html.gz", "garbage");
    write("plain.html", "<html><head></head></html>");
    write("commented.html", '<!-- <meta http-equiv="content-security-policy" content="x"> -->');

    expect(
      Object.keys(extractPrerenderedHashes({ directory: join(root, "prerendered"), log })),
    ).toEqual(["/index.html"]);
  });

  test("skips oversize values with a warning", () => {
    const many = Array.from({ length: 40 }, (_, i) => `'sha256-${String(i).padStart(43, "x")}='`);
    write("big.html", meta(`script-src ${many.join(" ")}`));
    write("ok.html", meta("script-src 'sha256-AAA='"));

    const pages = extractPrerenderedHashes({ directory: join(root, "prerendered"), log });
    expect(Object.keys(pages)).toEqual(["/ok.html"]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("/big.html");
  });
});

describe("buildReportOnlyBase", () => {
  test("renders directives, quotes keywords and appends reporting", () => {
    expect(
      buildReportOnlyBase({
        directives: { "default-src": ["self"], "img-src": ["self", "data:", "https://a.example"] },
        reportUri: "/_csp-report",
        reportTo: "csp-endpoint",
      }),
    ).toBe(
      "default-src 'self'; img-src 'self' data: https://a.example; report-uri /_csp-report; report-to csp-endpoint",
    );
  });

  test("rejects values that would inject directives", () => {
    expect(() => buildReportOnlyBase({ directives: { "img-src": ["a; script-src *"] } })).toThrow();
    expect(() => buildReportOnlyBase({ directives: { "img-src": ["a\nb"] } })).toThrow();
    expect(() => buildReportOnlyBase({ directives: { "img-src": ["'unsafe-inline'"] } })).toThrow();
    expect(() => buildReportOnlyBase({ directives: { "img-src; x": ["a"] } })).toThrow();
    expect(() => buildReportOnlyBase({ directives: {}, reportUri: "/x; script-src *" })).toThrow();
    expect(() => buildReportOnlyBase({ directives: {}, reportTo: 'a"b' })).toThrow();
    expect(() => buildReportOnlyBase({ directives: { "report-uri": ["/x"] } })).toThrow();
  });
});

describe("writeReportOnlyMap", () => {
  const options = { directives: { "default-src": ["self"] } };

  test("writes sorted, deterministic json", () => {
    write("b.html", meta("script-src 'sha256-BBB='"));
    write("a.html", meta("script-src 'sha256-AAA='"));
    const run = () => {
      writeReportOnlyMap({ out: root, directory: join(root, "prerendered"), options, log });
      return readFileSync(join(root, "csp-report-only.json"), "utf8");
    };
    const first = run();
    expect(run()).toBe(first);
    const parsed = JSON.parse(first);
    expect(parsed).toEqual({
      version: 1,
      base: "default-src 'self'",
      pages: { "/a.html": "sha256-AAA=|", "/b.html": "sha256-BBB=|" },
    });
    expect(Object.keys(parsed.pages)).toEqual(["/a.html", "/b.html"]);
  });

  test("includes paths.base in the key when the directory is the prerendered root", () => {
    write("base/index.html", meta("script-src 'sha256-AAA='"));
    writeReportOnlyMap({ out: root, directory: join(root, "prerendered"), options, log });
    expect(JSON.parse(readFileSync(join(root, "csp-report-only.json"), "utf8")).pages).toEqual({
      "/base/index.html": "sha256-AAA=|",
    });
  });

  test("adapters call it only when the option is set", () => {
    for (const file of ["../esb.ts", "../bun.ts"]) {
      const source = readFileSync(join(import.meta.dir, file), "utf8");
      expect(source).toMatch(
        /if \(options\.csp\?\.prerenderedReportOnly\) \{[\s\S]*?writeReportOnlyMap/,
      );
    }
  });
});
