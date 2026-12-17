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
      contentSecurityPolicy: { contentSecurityPolicy: string; override: true };
    };
    /**
     * Pass as `customHeadersBehavior` of a CloudFront `ResponseHeadersPolicy`.
     */
    customHeadersBehavior: {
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
  "script-src": ["self"],
  "style-src": ["self"],
  "img-src": ["self", "data:"],
  "font-src": ["self"],
  "connect-src": ["self"],
  "object-src": ["none"],
  "base-uri": ["self"],
  "form-action": ["self"],
};

const headerOnlyDirectives = [
  "frame-ancestors 'self'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
];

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
  const { sources = {}, allowUnsafe = false } = options;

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

  const value = headerOnlyDirectives.join("; ");

  return {
    csp: {
      mode: "auto",
      directives,
    },
    headers: {
      value,
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: value, override: true },
      },
      customHeadersBehavior: {
        customHeaders: [{ header: "Content-Security-Policy", value, override: true }],
      },
    },
  };
}
