import process from "node:process";

import {
  awsRequest,
  awsResponseBody,
  awsResponseHeaders,
  isAPIGatewayProxyEvent,
  runWithAwsContext,
} from "@beesolve/lambda-fetch-api";
import { protectHandler } from "@beesolve/lambda-function-url-protection/runtime";
import { keptActive } from "@beesolve/lambda-keep-active/runtime";
import { createReadableStream } from "@sveltejs/kit/node";
import type {
  APIGatewayProxyEvent,
  APIGatewayProxyEventV2,
  APIGatewayProxyResult,
  APIGatewayProxyResultV2,
  Context as LambdaContext,
} from "aws-lambda";
import { server } from "SERVER";

type Context = Omit<LambdaContext, "done" | "succeed" | "fail">;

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

async function respond(
  event: APIGatewayProxyEvent | APIGatewayProxyEventV2,
  context: Context,
): Promise<APIGatewayProxyResult | APIGatewayProxyResultV2> {
  const request = awsRequest(event);

  return runWithAwsContext(event, context, async () => {
    const response = await server.respond(request, {
      getClientAddress() {
        return request.headers.get("x-forwarded-for") ?? "";
      },
    });

    return {
      statusCode: response.status,
      ...awsResponseHeaders(response, isAPIGatewayProxyEvent(event) ? "v1" : "v2"),
      ...(await awsResponseBody(response)),
    };
  });
}

export const handler = keptActive(unprotected ? respond : protectHandler(respond));
