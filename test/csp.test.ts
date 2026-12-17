import { describe, expect, it, test } from "bun:test";

import { strictCsp } from "../csp.js";

describe("strictCsp", () => {
  test("defaults contain no unsafe or wildcard sources", () => {
    const { csp, headers } = strictCsp();

    expect(csp.mode).toBe("auto");
    expect(JSON.stringify(csp)).not.toContain("unsafe-");
    expect(JSON.stringify(csp)).not.toContain('"*"');
    expect(headers.value).not.toContain("unsafe-");
    expect(csp.directives?.["script-src"]).toEqual(["self"]);
    expect(csp.directives?.["object-src"]).toEqual(["none"]);
  });

  test("merges and deduplicates extra sources", () => {
    const { csp } = strictCsp({
      sources: {
        "script-src": ["https://analytics.example.com", "self", "https://analytics.example.com"],
      },
    });

    expect(csp.directives?.["script-src"]).toEqual(["self", "https://analytics.example.com"]);
    expect(csp.directives?.["style-src"]).toEqual(["self"]);
  });

  test("does not share state between calls", () => {
    strictCsp({ sources: { "img-src": ["https://img.example.com"] } });

    expect(strictCsp().csp.directives?.["img-src"]).toEqual(["self", "data:"]);
  });

  test.each(["unsafe-inline", "'unsafe-eval'", "unsafe-hashes", "*"])(
    "throws on %s without allowUnsafe",
    (source) => {
      expect(() => strictCsp({ sources: { "script-src": [source] } })).toThrow(/allowUnsafe/);
    },
  );

  test("allows unsafe sources with allowUnsafe", () => {
    const { csp } = strictCsp({
      sources: { "style-src": ["unsafe-inline"] },
      allowUnsafe: true,
    });

    expect(csp.directives?.["style-src"]).toEqual(["self", "unsafe-inline"]);
  });

  test("header carries the directives a meta tag ignores", () => {
    const { headers } = strictCsp();

    expect(headers.value).toContain("frame-ancestors 'self'");
    expect(headers.value).not.toContain("script-src");
    expect(headers.value).not.toContain("default-src");
    expect(headers.securityHeadersBehavior.contentSecurityPolicy).toEqual({
      contentSecurityPolicy: headers.value,
      override: true,
    });
    expect(headers.customHeadersBehavior.customHeaders).toEqual([
      { header: "Content-Security-Policy", value: headers.value, override: true },
    ]);
  });
});

describe("strictCsp reportPath", () => {
  it("adds report directives and the Reporting-Endpoints header", () => {
    const { csp, headers } = strictCsp({ reportPath: "/_csp-report" });

    expect(csp.directives?.["report-uri"]).toEqual(["/_csp-report"]);
    expect(headers.value).toContain("report-uri /_csp-report");
    expect(headers.value).toContain("report-to csp-endpoint");
    expect(headers.customHeadersBehavior.customHeaders).toContainEqual({
      header: "Reporting-Endpoints",
      value: 'csp-endpoint="/_csp-report"',
      override: true,
    });
  });

  it("does not add report directives by default", () => {
    const { csp, headers } = strictCsp();

    expect(csp.directives?.["report-uri"]).toBeUndefined();
    expect(headers.value).not.toContain("report-");
    expect(headers.customHeadersBehavior.customHeaders).toHaveLength(1);
  });

  it("rejects a relative or malformed report path", () => {
    expect(() => strictCsp({ reportPath: "csp" })).toThrow("reportPath");
    expect(() => strictCsp({ reportPath: "/a;b" })).toThrow("reportPath");
  });
});
