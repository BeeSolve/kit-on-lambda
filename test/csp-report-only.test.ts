import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import bun from "../bun.js";
import {
  buildReportOnlyBase,
  extractPrerenderedHashes,
  writeReportOnlyMap,
} from "../csp-report-only.js";
import esb from "../esb.js";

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

const required = { "script-src": ["self"], "style-src": ["self"] };

describe("buildReportOnlyBase", () => {
  test("requires script-src and style-src", () => {
    expect(() => buildReportOnlyBase({ directives: { "default-src": ["self"] } })).toThrow(
      /script-src/,
    );
    expect(() => buildReportOnlyBase({ directives: { "script-src": ["self"] } })).toThrow(
      /style-src/,
    );
  });

  test("renders directives, quotes keywords and appends reporting", () => {
    expect(
      buildReportOnlyBase({
        directives: { ...required, "img-src": ["self", "data:", "https://a.example"] },
        reportUri: "/_csp-report",
        reportTo: "csp-endpoint",
      }),
    ).toBe(
      "script-src 'self'; style-src 'self'; img-src 'self' data: https://a.example; report-uri /_csp-report; report-to csp-endpoint",
    );
  });

  test("rejects values that would inject directives", () => {
    expect(() =>
      buildReportOnlyBase({ directives: { ...required, "img-src": ["a; script-src *"] } }),
    ).toThrow();
    expect(() =>
      buildReportOnlyBase({ directives: { ...required, "img-src": ["a\nb"] } }),
    ).toThrow();
    expect(() =>
      buildReportOnlyBase({ directives: { ...required, "img-src": ["'unsafe-inline'"] } }),
    ).toThrow();
    expect(() => buildReportOnlyBase({ directives: { "img-src; x": ["a"] } })).toThrow();
    expect(() =>
      buildReportOnlyBase({ directives: required, reportUri: "/x; script-src *" }),
    ).toThrow();
    expect(() => buildReportOnlyBase({ directives: required, reportTo: 'a"b' })).toThrow();
    expect(() =>
      buildReportOnlyBase({ directives: { ...required, "report-uri": ["/x"] } }),
    ).toThrow();
  });
});

describe("writeReportOnlyMap", () => {
  const options = { directives: required };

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
      base: "script-src 'self'; style-src 'self'",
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
});

describe.each([
  ["esb", esb],
  ["bun", bun],
])("%s adapter", (_name, adapter) => {
  const stop = new Error("stop after the report-only step");

  // Runs adapt() against a minimal builder. writeServer throws, which ends adapt() right after
  // the asset, compress, report-only and verification steps and before any bundling.
  async function adapt(prerenderedReportOnly?: { directives: Record<string, Array<string>> }) {
    const out = join(root, "build");
    const builder = {
      log: { minor: () => {}, warn: (message: string) => warnings.push(message) },
      config: { paths: { base: "" }, csp: {} },
      getBuildDirectory: (name: string) => join(root, ".svelte-kit", name),
      writeClient: () => [],
      writePrerendered: (dir: string) => {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "index.html"), meta("script-src 'sha256-AAA='"));
        return ["index.html"];
      },
      compress: async () => {},
      writeServer: () => {
        throw stop;
      },
    };
    const instance = adapter({
      out,
      precompress: false,
      csp: prerenderedReportOnly && { prerenderedReportOnly },
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal fake of the Builder
    const fake = builder as unknown as Parameters<typeof instance.adapt>[0];
    const error = await Promise.resolve(instance.adapt(fake)).catch((reason: unknown) => reason);
    expect(error).toBe(stop);
    return join(out, "csp-report-only.json");
  }

  test("writes csp-report-only.json when the option is set", async () => {
    const file = await adapt({ directives: required });

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      base: "script-src 'self'; style-src 'self'",
      pages: { "/index.html": "sha256-AAA=|" },
    });
  });

  test("writes nothing when the option is not set", async () => {
    expect(existsSync(await adapt())).toBe(false);
  });
});
