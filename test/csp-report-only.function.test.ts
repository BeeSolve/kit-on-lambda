import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const path = new URL("../files/csp-report-only/function.js", import.meta.url);

type Response = { statusCode: number; headers: Record<string, { value: string }> };
type Handler = (event: { request: { uri: string }; response: Response }) => Promise<Response>;

const base = "default-src 'self'; script-src 'self'; style-src 'self'; report-uri /_csp-report";

function load(entries: Record<string, string>, failing = false): Handler {
  const source = readFileSync(path, "utf-8").replace(
    /^import cf from ["']cloudfront["'];$/m,
    "const cf = globalThis.__cf;",
  );
  const cf = {
    kvs: () => ({
      get: async (key: string) => {
        if (failing || !(key in entries)) {
          throw new Error(`no key ${key}`);
        }
        return entries[key];
      },
    }),
  };
  const file = join(mkdtempSync(join(tmpdir(), "csp-fn-")), "function.mjs");
  writeFileSync(file, `${source}\nexport { handler };`);
  Object.assign(globalThis, { __cf: cf });
  const loaded: { handler: Handler } = require(file);
  return loaded.handler;
}

async function run(handler: Handler, uri: string): Promise<Response> {
  const response = { statusCode: 200, headers: { "content-type": { value: "text/html" } } };
  return handler({ request: { uri }, response });
}

const header = "content-security-policy-report-only";

describe("csp-report-only function", () => {
  it("is smaller than the CloudFront Function limit", () => {
    expect(statSync(path).size).toBeLessThan(10240);
  });

  it("avoids syntax the CloudFront runtime rejects", () => {
    // cloudfront-js-2.0 fails with "Token \"{\" not supported" on optional catch bindings.
    expect(readFileSync(path, "utf-8")).not.toMatch(/catch\s*\{/);
  });

  it("does nothing when the flag is off or missing", async () => {
    const pages = { "/a.html": "sha256-aaa|", __base: base };

    expect(
      (await run(load({ ...pages, __flag: "off" }), "/a.html")).headers[header],
    ).toBeUndefined();
    expect((await run(load(pages), "/a.html")).headers[header]).toBeUndefined();
  });

  it("merges the page hashes into the base policy", async () => {
    const handler = load({ __flag: "on", __base: base, "/a.html": "sha256-aaa sha256-bbb|" });

    const response = await run(handler, "/a.html");

    expect(response.headers[header]?.value).toBe(
      "default-src 'self'; script-src 'self' 'sha256-aaa' 'sha256-bbb'; style-src 'self'; report-uri /_csp-report",
    );
    expect(response.headers["content-type"]?.value).toBe("text/html");
  });

  it("merges style hashes", async () => {
    const handler = load({ __flag: "on", __base: base, "/a.html": "sha256-aaa|sha256-sss" });

    const response = await run(handler, "/a.html");

    expect(response.headers[header]?.value).toContain("style-src 'self' 'sha256-sss'");
  });

  it("adds a directive that the base lacks", async () => {
    const handler = load({
      __flag: "on",
      __base: "default-src 'self'",
      "/a.html": "sha256-aaa|",
    });

    expect((await run(handler, "/a.html")).headers[header]?.value).toBe(
      "default-src 'self'; script-src 'sha256-aaa'",
    );
  });

  it("leaves unknown paths unchanged", async () => {
    const handler = load({ __flag: "on", __base: base, "/a.html": "sha256-aaa|" });

    expect((await run(handler, "/other.html")).headers[header]).toBeUndefined();
  });

  it("applies only to allowed prefixes", async () => {
    const entries = {
      __flag: "on",
      __base: base,
      __allow: JSON.stringify(["/docs/"]),
      "/a.html": "sha256-aaa|",
      "/docs/b.html": "sha256-bbb|",
    };
    const handler = load(entries);

    expect((await run(handler, "/a.html")).headers[header]).toBeUndefined();
    expect((await run(handler, "/docs/b.html")).headers[header]).toBeDefined();
  });

  it("returns the response unchanged when the store fails", async () => {
    const response = await run(load({}, true), "/a.html");

    expect(response).toEqual({
      statusCode: 200,
      headers: { "content-type": { value: "text/html" } },
    });
  });

  it("returns the response unchanged on a malformed allow list", async () => {
    const handler = load({ __flag: "on", __base: base, __allow: "{", "/a.html": "sha256-aaa|" });

    expect((await run(handler, "/a.html")).headers[header]).toBeUndefined();
  });
});
