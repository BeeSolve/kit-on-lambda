import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Builder } from "@sveltejs/kit";

import { reportViolations, verifyCsp } from "../csp-verify.js";
import adapterEsb from "../esb.js";
import { cspVerificationMode, hasCspConfigured } from "../util.js";

const SCRIPT = "window.__app = 1;";
const STYLE = "body{margin:0}";
const hash = (body: string) => `'sha256-${createHash("sha256").update(body).digest("base64")}'`;

function page(props: { meta?: string; head?: string; body?: string }): string {
  const { meta = "script-src 'self'; style-src 'self'", head = "", body = "" } = props;
  return `<!doctype html>\n<html><head>\n<meta http-equiv="content-security-policy" content="${meta}">\n${head}\n</head><body>${body}</body></html>\n`;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "csp-verify-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(name: string, html: string): string {
  const file = join(dir, name);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, html);
  return file;
}

describe("verifyCsp", () => {
  test("accepts a page with hashed inline code and external assets", async () => {
    write(
      "index.html",
      page({
        meta: `script-src 'self' ${hash(SCRIPT)}; style-src 'self' ${hash(STYLE)}`,
        head: `<link rel="stylesheet" href="/a.css"><style>${STYLE}</style><script>${SCRIPT}</script><script src="/a.js"></script><script type="application/json">{"a":1}</script>`,
        body: `<a href="/x" class="a">x</a><p>style="display:none" onclick="x"</p>`,
      }),
    );

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("accepts nonce attributes", async () => {
    write("a.html", page({ head: `<script nonce="abc">${SCRIPT}</script>` }));

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("reports inline style attributes", async () => {
    const file = write("index.html", page({ body: `\n<div style="display: contents">x</div>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      file,
      rule: "inline-style-attribute",
      snippet: `<div style="display: contents">`,
    });
    expect(violations[0]?.line).toBe(6);
  });

  test("reports inline event handlers", async () => {
    write("a.html", page({ body: `<button onclick="go()">x</button>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: "inline-event-handler",
      snippet: `<button onclick="go()">`,
    });
  });

  test("reports javascript: URLs", async () => {
    write("a.html", page({ body: `<a href=" JavaScript:alert(1)">x</a>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("javascript-url");
  });

  test("reports inline script without nonce or matching hash", async () => {
    write(
      "a.html",
      page({ meta: `script-src 'self' ${hash("other")}`, head: `<script>${SCRIPT}</script>` }),
    );

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ rule: "inline-script-unprotected" });
    expect(violations[0]?.snippet).toContain(SCRIPT);
  });

  test("reports inline style without nonce or matching hash", async () => {
    write("a.html", page({ head: `<style>${STYLE}</style>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("inline-style-unprotected");
  });

  test.each([
    "script-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-eval'",
    "style-src 'self' 'unsafe-hashes'",
    "img-src *",
    "connect-src https:",
  ])("reports unsafe CSP source in %s", async (meta) => {
    write("a.html", page({ meta }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.rule).toBe("unsafe-csp-source");
    expect(violations[0]?.snippet).toBe(meta.replace("'self' ", ""));
  });

  test("decodes HTML entities in the meta policy", async () => {
    write("a.html", page({ meta: "script-src &#39;self&#39; &#39;unsafe-inline&#39;" }));

    expect(await verifyCsp({ directories: [dir] })).toHaveLength(1);
  });

  test("ignores precompressed files and non-HTML files", async () => {
    write("a.html.br", `<div style="x">`);
    write("a.html.gz", `<div style="x">`);
    write("a.js", `<div style="x">`);

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("walks nested directories and skips missing ones", async () => {
    write("deep/er/a.html", page({ body: `<i style="a"></i>` }));

    const violations = await verifyCsp({ directories: [join(dir, "missing"), dir] });

    expect(violations).toHaveLength(1);
    expect(violations[0]?.file).toBe(join(dir, "deep/er/a.html"));
  });

  test("scans listed template files and skips missing ones", async () => {
    const template = write(
      "src/app.html",
      `<html><body><div style="display: contents">%sveltekit.body%</div></body></html>`,
    );

    const violations = await verifyCsp({
      directories: [],
      files: [join(dir, "src/missing.html"), template],
    });

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ file: template, rule: "inline-style-attribute" });
  });

  test("truncates long snippets", async () => {
    write("a.html", page({ body: `<div style="${"a".repeat(300)}"></div>` }));

    const [violation] = await verifyCsp({ directories: [dir] });

    expect(violation?.snippet.length).toBeLessThanOrEqual(120);
  });
});

describe("verifyCsp evasion and false positives", () => {
  test.each([
    ["decimal entity", `<a href="&#106;avascript:alert(1)">x</a>`],
    ["hex entity", `<a href="&#x6A;avascript:alert(1)">x</a>`],
    ["entity tab", `<a href="java&#9;script:alert(1)">x</a>`],
    ["named newline", `<a href="java&NewLine;script:alert(1)">x</a>`],
    ["raw tab", `<a href="java\tscript:alert(1)">x</a>`],
    ["raw newline", `<a href="java\nscript:alert(1)">x</a>`],
  ])("reports javascript: URLs hidden by %s", async (_name, body) => {
    write("a.html", page({ body }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations.map((v) => v.rule)).toEqual(["javascript-url"]);
  });

  test.each(["script-src", "script-src-elem"])(
    "flags data: in %s of the meta policy",
    async (d) => {
      write("a.html", page({ meta: `${d} 'self' data:` }));

      const violations = await verifyCsp({ directories: [dir] });

      expect(violations).toMatchObject([{ rule: "unsafe-csp-source", snippet: `${d} data:` }]);
    },
  );

  test("allows data: in img-src", async () => {
    write("a.html", page({ meta: "script-src 'self'; img-src 'self' data:" }));

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("ignores markup inside textarea content", async () => {
    write(
      "a.html",
      page({
        body: `<textarea><script>x()</script><div style="a" onclick="b"></div></textarea>`,
      }),
    );

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("still checks the textarea tag and markup after it", async () => {
    write("a.html", page({ body: `<textarea style="a">t</textarea><div onclick="b"></div>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations.map((v) => v.rule)).toEqual([
      "inline-style-attribute",
      "inline-event-handler",
    ]);
  });

  test("ignores script text inside an srcdoc attribute", async () => {
    write(
      "a.html",
      page({
        body: `<iframe srcdoc="<script>alert(1)</script><p style='a'>x</p>"></iframe><iframe srcdoc='<script>1</script>'></iframe>`,
      }),
    );

    expect(await verifyCsp({ directories: [dir] })).toEqual([]);
  });

  test("still reports an inline script after an srcdoc attribute", async () => {
    write("a.html", page({ body: `<iframe srcdoc="<b>x</b>"></iframe><script>x()</script>` }));

    const violations = await verifyCsp({ directories: [dir] });

    expect(violations.map((v) => v.rule)).toEqual(["inline-script-unprotected"]);
  });
});

describe("reportViolations", () => {
  const violations = [
    { file: "a.html", line: 3, rule: "inline-style-attribute", snippet: "<i style>" },
    { file: "b.html", line: 9, rule: "javascript-url", snippet: "<a href>" },
  ] as const;

  test("fail mode throws and lists every violation", () => {
    expect(() =>
      reportViolations({ violations: [...violations], mode: "fail", log: { warn: () => {} } }),
    ).toThrow(/a\.html:3 inline-style-attribute <i style>[\s\S]*b\.html:9 javascript-url <a href>/);
  });

  test("warn mode logs the same text and does not throw", () => {
    const logged: Array<string> = [];

    reportViolations({
      violations: [...violations],
      mode: "warn",
      log: { warn: (message) => logged.push(message) },
    });

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("a.html:3 inline-style-attribute <i style>");
    expect(logged[0]).toContain("b.html:9 javascript-url <a href>");
  });

  test("does nothing without violations", () => {
    reportViolations({ violations: [], mode: "fail", log: { warn: () => {} } });
  });
});

describe("hasCspConfigured", () => {
  test.each([
    [undefined, false],
    [{}, false],
    [{ mode: "auto", directives: {}, reportOnly: {} }, false],
    [{ directives: { "script-src": ["self"] } }, true],
    [{ reportOnly: { "script-src": ["self"] } }, true],
  ])("%j -> %p", (csp, expected) => {
    expect(hasCspConfigured({ config: { csp } })).toBe(expected);
  });
});

describe("cspVerificationMode", () => {
  const mode = (csp: object, explicit?: "fail" | "warn") =>
    cspVerificationMode({ builder: { config: { csp } }, mode: explicit });

  test("defaults to fail when enforcing directives are set", () => {
    expect(mode({ directives: { "script-src": ["self"] } })).toBe("fail");
    expect(
      mode({ directives: { "script-src": ["self"] }, reportOnly: { "img-src": ["self"] } }),
    ).toBe("fail");
  });

  test("defaults to warn when only reportOnly is set", () => {
    expect(mode({ reportOnly: { "script-src": ["self"] } })).toBe("warn");
  });

  test("an explicit mode always wins", () => {
    expect(mode({ reportOnly: { "script-src": ["self"] } }, "fail")).toBe("fail");
    expect(mode({ directives: { "script-src": ["self"] } }, "warn")).toBe("warn");
  });
});

describe("adapter", () => {
  function fakeBuilder(csp: object, out: string) {
    const noop = () => {};
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a minimal fake of the Builder methods the adapter calls before the CSP check
    return {
      config: {
        paths: { base: "" },
        csp,
        files: { appTemplate: join(out, "app.html"), errorTemplate: join(out, "error.html") },
      },
      getBuildDirectory: (name: string) => join(out, ".svelte-kit", name),
      log: { minor: noop, warn: noop },
      writeClient: (to: string) => {
        mkdirSync(to, { recursive: true });
        writeFileSync(join(to, "bad.html"), `<div style="x"></div>`);
        return [];
      },
      writePrerendered: (to: string) => {
        mkdirSync(to, { recursive: true });
        return [];
      },
      compress: async () => {},
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same fake as above
    } as unknown as Builder;
  }

  test("adapt() rejects in default fail mode when csp is configured", async () => {
    const out = join(dir, "build");
    const adapter = adapterEsb({ out, precompress: false });

    let failure: unknown;
    try {
      await adapter.adapt(fakeBuilder({ directives: { "script-src": ["self"] } }, dir));
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).toContain("inline-style-attribute");
  });

  test("adapt() only warns when just reportOnly is configured", async () => {
    const out = join(dir, "build");
    const adapter = adapterEsb({ out, precompress: false });

    let failure: unknown;
    try {
      await adapter.adapt(fakeBuilder({ reportOnly: { "script-src": ["self"] } }, dir));
    } catch (error) {
      failure = error;
    }

    expect(String(failure)).not.toContain("inline-style-attribute");
  });
});
