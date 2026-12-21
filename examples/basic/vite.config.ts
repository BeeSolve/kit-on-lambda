import { sveltekit } from "@sveltejs/kit/vite";
import { strictCsp } from "kit-on-lambda/csp";
import { defineConfig } from "vite";

const adapterType = process.env.ADAPTER_TYPE ?? "esb";
const out = process.env.ADAPTER_OUT ?? "build";

// Trial policy for prerendered pages. The enforcing policy stays the meta tag from `csp` below.
const csp = {
  prerenderedReportOnly: {
    directives: {
      "default-src": ["self"],
      "script-src": ["self"],
      "style-src": ["self"],
      "object-src": ["none"],
      "frame-ancestors": ["self"],
    },
    reportUri: "/_csp-report",
  },
};

const adapter =
  adapterType === "bun"
    ? (await import("kit-on-lambda/bun")).default({ out, runtime: "node", csp })
    : (await import("kit-on-lambda")).default({ out, csp });

export default defineConfig(async () => ({
  plugins: [
    await sveltekit({
      adapter,
      csp: strictCsp({ reportPath: "/_csp-report" }).csp,
      inlineStyleThreshold: 0,
    }),
  ],
}));
