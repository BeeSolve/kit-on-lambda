import { sveltekit } from "@sveltejs/kit/vite";
import { strictCsp } from "kit-on-lambda/csp";
import { defineConfig } from "vite";

const adapterType = process.env.ADAPTER_TYPE ?? "esb";
const out = process.env.ADAPTER_OUT ?? "build";

const adapter =
  adapterType === "bun"
    ? (await import("kit-on-lambda/bun")).default({ out, runtime: "node" })
    : (await import("kit-on-lambda")).default({ out });

export default defineConfig(async () => ({
  plugins: [
    await sveltekit({
      adapter,
      csp: strictCsp({ reportPath: "/_csp-report" }).csp,
      inlineStyleThreshold: 0,
    }),
  ],
}));
