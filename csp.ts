import type { Config } from "@sveltejs/kit/vite";

/**
 * Directives that `strictCsp()` lets you extend with extra sources.
 */
type FetchDirective =
  | "script-src"
  | "style-src"
  | "img-src"
  | "font-src"
  | "connect-src"
  | "media-src"
  | "frame-src"
  | "worker-src"
  | "manifest-src";

interface StrictCspOptions {
  /**
   * Extra sources merged into a directive, for example
   * `{ "script-src": ["https://analytics.example.com"] }`.
   *
   * Sources are deduplicated. Keyword sources use the SvelteKit spelling
   * (`self`, `none`) without quotes.
   */
  sources?: Partial<Record<FetchDirective, Array<string>>>;
  /**
   * Allow `unsafe-inline`, `unsafe-eval`, `unsafe-hashes` and `*` in `sources`.
   * Without this flag such sources make `strictCsp()` throw.
   *
   * @default false
   */
  allowUnsafe?: boolean;
  /**
   * Path of a CSP report endpoint, for example `"/_csp-report"` from the CDK `cspReporting`
   * option. Adds `report-uri` and `report-to csp-endpoint` to the header and a
   * `Reporting-Endpoints` header to `headers.customHeadersBehavior`.
   *
   * Prerendered pages carry their policy in a `<meta>` tag, which browsers cannot report
   * from. Only the header policy reports.
   *
   * @default No report directives.
   */
  reportPath?: string;
  /**
   * Sources for `frame-ancestors`, which decides who may embed the app in a frame.
   * `["none"]` forbids every frame, `["self", "https://parent.example.com"]` allows the app
   * and one parent. Keywords use the SvelteKit spelling (`self`, `none`) without quotes.
   *
   * @default ["self"]
   */
  frameAncestors?: Array<string>;
}

interface StrictCsp {
  /**
   * Value for the `csp` option of `sveltekit()` in `vite.config.ts`. Uses mode `auto`: SvelteKit adds
   * nonces (dynamic pages) or hashes (prerendered pages) for its inline scripts
   * and styles.
   */
  csp: NonNullable<Config["csp"]>;
  headers: {
    /**
     * Header-only directives as a `Content-Security-Policy` header value.
     *
     * SvelteKit renders the policy of prerendered pages as a `<meta>` tag, and
     * browsers ignore `frame-ancestors`, `report-uri` and `sandbox` there. Serve
     * these directives as a response header instead. Browsers enforce every
     * policy they receive, so this header adds to the `<meta>` policy.
     *
     * It deliberately omits `default-src`, `script-src` and `style-src`: the
     * hashes SvelteKit computes for inline code live only in the `<meta>` tag,
     * so a header with those directives would block prerendered pages.
     */
    value: string;
    /**
     * Pass as `securityHeadersBehavior` of a CloudFront `ResponseHeadersPolicy`.
     */
    securityHeadersBehavior: {
      contentSecurityPolicy: { contentSecurityPolicy: string; override: false };
    };
    /**
     * Pass as `customHeadersBehavior` of a CloudFront `ResponseHeadersPolicy`, together with
     * `securityHeadersBehavior`. Only set when `reportPath` is given, because CloudFront rejects
     * `Content-Security-Policy` as a custom header, so it can only travel in
     * `securityHeadersBehavior`.
     */
    customHeadersBehavior?: {
      customHeaders: Array<{ header: string; value: string; override: true }>;
    };
  };
}

const unsafeSources = new Set([
  "unsafe-inline",
  "unsafe-eval",
  "unsafe-hashes",
  "'unsafe-inline'",
  "'unsafe-eval'",
  "'unsafe-hashes'",
  "*",
]);

const defaultDirectives: Record<string, Array<string>> = {
  "default-src": ["self"],
  "script-src": ["self"],
  "style-src": ["self"],
  "img-src": ["self", "data:"],
  "font-src": ["self"],
  "connect-src": ["self"],
  "object-src": ["none"],
  "base-uri": ["self"],
  "form-action": ["self"],
};

const headerOnlyDirectives = ["base-uri 'self'", "form-action 'self'", "object-src 'none'"];

/**
 * Strict Content Security Policy preset for SvelteKit on kit-on-lambda.
 *
 * ```js
 * // vite.config.ts
 * import { strictCsp } from "kit-on-lambda/csp";
 *
 * const { csp, headers } = strictCsp();
 * export default defineConfig({ plugins: [sveltekit({ adapter, csp })] });
 * ```
 *
 * The returned `csp` contains no `unsafe-*` source. Pass `headers` to the CDK
 * `responseHeadersPolicy` so `frame-ancestors` is enforced too.
 */
export function strictCsp(options: StrictCspOptions = {}): StrictCsp {
  const { sources = {}, allowUnsafe = false, reportPath, frameAncestors = ["self"] } = options;

  const directives: Record<string, Array<string>> = {};
  for (const [name, values] of Object.entries(defaultDirectives)) {
    directives[name] = [...values];
  }

  for (const [name, extra] of Object.entries(sources)) {
    if (extra == null) continue;

    if (!allowUnsafe) {
      const unsafe = extra.filter((source) => unsafeSources.has(source.trim()));
      if (unsafe.length > 0) {
        throw new Error(
          `strictCsp: "${unsafe.join('", "')}" in "${name}" weakens the policy. Pass allowUnsafe: true to opt in.`,
        );
      }
    }

    directives[name] = [...new Set([...(directives[name] ?? []), ...extra])];
  }

  if (!allowUnsafe && frameAncestors.some((source) => unsafeSources.has(source.trim()))) {
    throw new Error(
      `strictCsp: "*" in "frameAncestors" weakens the policy. Pass allowUnsafe: true to opt in.`,
    );
  }

  if (
    frameAncestors.length === 0 ||
    (frameAncestors.includes("none") && frameAncestors.length > 1)
  ) {
    throw new Error(
      `strictCsp: frameAncestors must be ["none"] or a non-empty list of sources without "none".`,
    );
  }

  // SvelteKit omits `frame-ancestors` from the `<meta>` tag and keeps it in dynamic page headers.
  directives["frame-ancestors"] = [...new Set(frameAncestors)];

  if (reportPath != null && !/^\/[\w\-./~]*$/.test(reportPath)) {
    throw new Error(`strictCsp: reportPath "${reportPath}" must be an absolute path.`);
  }

  // SvelteKit drops `report-uri` from the `<meta>` tag and keeps it in dynamic page headers.
  if (reportPath != null) directives["report-uri"] = [reportPath];

  const value = [
    `frame-ancestors ${directives["frame-ancestors"].map(quoteKeyword).join(" ")}`,
    ...headerOnlyDirectives,
    ...(reportPath != null ? [`report-uri ${reportPath}`, "report-to csp-endpoint"] : []),
  ].join("; ");
  const customHeadersBehavior =
    reportPath != null
      ? {
          customHeaders: [
            {
              header: "Reporting-Endpoints",
              value: `csp-endpoint="${reportPath}"`,
              override: true,
            } as const,
          ],
        }
      : undefined;

  return {
    csp: {
      mode: "auto",
      directives,
    },
    headers: {
      value,
      securityHeadersBehavior: {
        // Not overridden: the policy SvelteKit sends with dynamic pages holds the nonces for
        // `script-src` and `style-src`. CloudFront adds this header only to responses without one
        // (static files and prerendered pages).
        contentSecurityPolicy: { contentSecurityPolicy: value, override: false },
      },
      customHeadersBehavior,
    },
  };
}

function quoteKeyword(source: string): string {
  return source === "self" || source === "none" ? `'${source}'` : source;
}
