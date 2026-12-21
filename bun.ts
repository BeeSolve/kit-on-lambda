import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Adapter, Builder } from "@sveltejs/kit";

import { writeReportOnlyMap } from "./csp-report-only.js";
import { reportViolations, verifyCsp } from "./csp-verify.js";
import {
  computeRoutes,
  cspTemplateFiles,
  cspVerificationMode,
  hasCspConfigured,
  detectPackageManager,
  installCommand,
  resolveExternalDependencies,
} from "./util.js";

interface AdapterOptions {
  /**
   * @default "build"
   */
  out?: string;
  /**
   * @default true
   */
  precompress?: boolean;
  /**
   * With Bun you can choose if you want to build fro "bun" or "node" runtime
   *
   * @default "bun"
   */
  runtime?: "bun" | "node";
  /**
   * Packages to leave unbundled (passed through to Bun's `external`).
   *
   * The adapter already externalizes the adapter's own runtime dependencies.
   * Add entries here when a dependency must stay a runtime `import` rather than
   * being inlined — most notably for OpenTelemetry auto-instrumentation:
   * `import-in-the-middle` can only patch modules that are still real `import`s
   * at runtime, so packages you want auto-instrumented (and the instrumentation
   * packages themselves) must be listed here and shipped in `node_modules`
   * alongside the handler.
   *
   * @example ["@opentelemetry/*", "import-in-the-middle", "require-in-the-middle"]
   * @default []
   */
  external?: Array<string>;
  /**
   * Build-time check of the prerendered and client HTML and the SvelteKit
   * app and error templates against a strict
   * Content Security Policy: inline `style` attributes, inline `on*` handlers,
   * `javascript:` URLs, inline scripts and styles without nonce or hash, and
   * `unsafe-inline`, `unsafe-eval` or wildcard sources in the CSP `<meta>` tag.
   *
   * The check runs only when `csp` is configured in the SvelteKit config, so apps without a CSP
   * are not affected.
   */
  csp?: {
    /**
     * `"fail"` stops the build and lists every violation, `"warn"` logs them
     * and continues.
     *
     * @default "fail" when `kit.csp.directives` is set, "warn" when only `kit.csp.reportOnly` is set
     */
    mode?: "fail" | "warn";
    /**
     * Writes `csp-report-only.json` next to the build output with a base policy and the hashes of
     * the inline scripts and styles of every prerendered page. The CDK `cspReportOnly` option
     * uses it to send a `Content-Security-Policy-Report-Only` header for prerendered pages.
     *
     * Sources use the SvelteKit spelling (`self`, `none`), keyword sources are quoted for you.
     * Script and style hashes of each page are merged into `script-src` and `style-src`.
     * Nothing is written when this option is not set.
     */
    prerenderedReportOnly?: {
      directives: Record<string, Array<string>>;
      reportUri?: string;
      reportTo?: string;
    };
  };
  /**
   * Options for Bun build
   */
  buildOptions?: {
    /**
     * @default true
     */
    minify?: boolean;
    /**
     * @default "linked"
     */
    sourcemap?: "linked" | "none" | "inline" | "external";
  };
}

const files = fileURLToPath(new URL("./files", import.meta.url).href);

export default (options: AdapterOptions = {}): Adapter => {
  const { out = "build", precompress = true, runtime = "bun", external = [] } = options;

  return {
    name: "kit-on-lambda",
    async adapt(builder: Builder) {
      const tmp = builder.getBuildDirectory("adapter-bun-build-lambda");

      rmSync(out, { force: true, recursive: true });
      rmSync(tmp, { force: true, recursive: true });
      mkdirSync(tmp, { recursive: true });

      builder.log.minor("Copying assets");
      const clientFiles = builder.writeClient(`${out}/client${builder.config.paths.base}`);
      const prerenderedFiles = builder.writePrerendered(
        `${out}/prerendered${builder.config.paths.base}`,
      );

      if (precompress) {
        builder.log.minor("Compressing assets");
        await Promise.all([
          builder.compress(`${out}/client`),
          builder.compress(`${out}/prerendered`),
        ]);
      }

      if (options.csp?.prerenderedReportOnly) {
        builder.log.minor("Writing CSP report-only hashes");
        writeReportOnlyMap({
          out,
          directory: `${out}/prerendered`,
          options: options.csp.prerenderedReportOnly,
          log: builder.log,
        });
      }

      if (hasCspConfigured(builder)) {
        builder.log.minor("Verifying Content Security Policy");
        reportViolations({
          violations: await verifyCsp({
            directories: [`${out}/client`, `${out}/prerendered`],
            files: cspTemplateFiles(builder),
          }),
          mode: cspVerificationMode({ builder, mode: options.csp?.mode }),
          log: builder.log,
        });
      }

      builder.log.minor("Building server");

      builder.writeServer(tmp);
      builder.generateServerInstance(`${tmp}/server.js`, { serverDirectory: tmp });

      const pkg = JSON.parse(readFileSync("package.json", "utf8"));

      const substitute = (src: string) => src.replaceAll('"SERVER"', '"./server.js"');

      writeFileSync(
        `${tmp}/handler.ts`,
        substitute(readFileSync(`${files}/${runtime}/handler.ts`, "utf8")),
      );
      writeFileSync(
        `${tmp}/stream.ts`,
        substitute(readFileSync(`${files}/${runtime}/stream.ts`, "utf8")),
      );

      const input: Record<string, string> = {
        handler: `${tmp}/handler.ts`,
        stream: `${tmp}/stream.ts`,
      };

      const hasInstrumentation = builder.hasServerInstrumentationFile();
      let initializer: string | undefined;

      if (hasInstrumentation) {
        input["instrumentation.server"] = `${tmp}/instrumentation.server.js`;
        initializer = builder.createInstrumentationInitializer({
          outputDirectory: tmp,
          serverDirectory: tmp,
        });
        input.initializer = initializer;
      }

      const result = await Bun.build({
        entrypoints: Object.values(input),
        external: [
          ...Object.keys(pkg.dependencies || {}).map((d) =>
            new RegExp(`^${d}(\\/.*)?$`).toString(),
          ),
          ...external,
        ],
        target: runtime,
        minify: options.buildOptions?.minify ?? true,
        outdir: `${out}/server`,
        splitting: true,
        sourcemap: options.buildOptions?.sourcemap ?? "linked",
      });

      if (!result.success) {
        console.error("Build failed:", result.logs);
        process.exit(1);
      }

      writeExternalManifest({
        builder,
        external,
        runtime,
        serverDir: `${out}/server`,
      });

      if (hasInstrumentation && initializer != null) {
        for (const entry of ["handler", "stream"]) {
          builder.instrument({
            entrypoint: `${out}/server/${entry}.js`,
            instrumentation: `${out}/server/instrumentation.server.js`,
            initializer: `${out}/server/${basename(initializer)}`,
            start: `${out}/server/${entry}.start.js`,
            module: {
              exports: ["handler"],
            },
          });
        }
      }

      writeFileSync(
        join(out, "routes.json"),
        JSON.stringify(computeRoutes([...clientFiles, ...prerenderedFiles])),
      );
    },

    supports: {
      read: () => true,
      instrumentation: () => true,
    },
  };
};

/**
 * Write `server/package.json`. The server bundle is ESM, so it always declares
 * `"type": "module"`. When the adapter was given `external` packages, those are
 * resolved to pinned versions and installed into `server/node_modules` so they
 * ship alongside the handler (the Lambda bundles the whole `server/` directory).
 * This is required for OpenTelemetry auto-instrumentation, which can only patch
 * packages that remain real runtime `import`s.
 */
function writeExternalManifest(props: {
  builder: Builder;
  external: Array<string>;
  runtime: "bun" | "node";
  serverDir: string;
}): void {
  const { builder, external, serverDir } = props;

  const dependencies = resolveExternalDependencies({
    external,
    nodeModulesDir: join(process.cwd(), "node_modules"),
  });

  writeFileSync(
    join(serverDir, "package.json"),
    JSON.stringify({ type: "module", private: true, dependencies }, null, 2),
  );

  const names = Object.keys(dependencies);
  if (names.length === 0) return;

  const manager = detectPackageManager(process.cwd());
  const [command, ...args] = installCommand(manager);
  builder.log.minor(`Installing ${names.length} external package(s) into server/ with ${manager}`);
  if (command == null) return;
  execFileSync(command, args, { cwd: serverDir, stdio: "inherit" });
}
