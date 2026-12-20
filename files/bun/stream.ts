import process from "node:process";

import { asResponseStreamHandler } from "@beesolve/lambda-fetch-api";
import { protectFetch } from "@beesolve/lambda-function-url-protection/runtime";
import { keptActiveStreaming } from "@beesolve/lambda-keep-active/runtime";
import { createReadableStream } from "@sveltejs/kit/node";
import { server } from "SERVER";

await server.init({
  env: definedEnv(process.env),
  read: createReadableStream,
});

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(env)) {
    if (value != null) entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

const unprotected =
  process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN === "true" && (process.env.ORIGIN_TOKEN ?? "") === "";

async function respond(request: Request): Promise<Response> {
  return server.respond(request, {
    getClientAddress() {
      return request.headers.get("x-forwarded-for") ?? "";
    },
  });
}

export const handler = keptActiveStreaming(
  asResponseStreamHandler(unprotected ? respond : protectFetch(respond)),
);
