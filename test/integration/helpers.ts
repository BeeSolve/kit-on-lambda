import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context as LambdaContext,
} from "aws-lambda";

type Context = Omit<LambdaContext, "done" | "succeed" | "fail">;

const __dirname = dirname(fileURLToPath(import.meta.url));

export const examplesDir = join(__dirname, "../../examples");
export const infraDir = join(examplesDir, "infra");

const localServers: Array<ReturnType<typeof Bun.serve>> = [];

export function stopLocalServers() {
  for (const server of localServers) void server.stop();
  localServers.length = 0;
}

export async function deployLocalLambda(functionName: string, serverDir: string): Promise<string> {
  // The handlers read the origin token at init (@beesolve/lambda-function-url-protection v2).
  process.env.ORIGIN_TOKEN ??= "local-integ-origin-token";
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- typing the shape of a dynamically imported handler module
  const { handler } = (await import(`${serverDir}/handler.js`)) as {
    handler: (
      event: APIGatewayProxyEventV2,
      context: Context,
    ) => Promise<APIGatewayProxyStructuredResultV2>;
  };

  const server = Bun.serve({
    port: 0,
    fetch: async (req: Request) => {
      const url = new URL(req.url);
      const cookieHeader = req.headers.get("cookie");

      const event: APIGatewayProxyEventV2 = {
        version: "2.0",
        routeKey: `${req.method} ${url.pathname}`,
        rawPath: url.pathname,
        rawQueryString: url.search.slice(1),
        headers: {
          ...Object.fromEntries(req.headers.entries()),
          "x-origin-token": process.env.ORIGIN_TOKEN ?? "",
        },
        cookies: cookieHeader ? cookieHeader.split(";").map((c) => c.trim()) : undefined,
        requestContext: {
          apiId: "local",
          domainName: "localhost",
          domainPrefix: "localhost",
          http: {
            method: req.method,
            path: url.pathname,
            protocol: "HTTP/1.1",
            sourceIp: "127.0.0.1",
            userAgent: req.headers.get("user-agent") ?? "",
          },
          routeKey: `${req.method} ${url.pathname}`,
          stage: "$default",
          time: new Date().toUTCString(),
          timeEpoch: Date.now(),
          accountId: "000000000000",
          requestId: crypto.randomUUID(),
        },
        isBase64Encoded: false,
        body: (await req.text()) || undefined,
      };

      const fakeContext: Context = {
        functionName,
        functionVersion: "$LATEST",
        invokedFunctionArn: `arn:aws:lambda:eu-central-1:000000000000:function:${functionName}`,
        memoryLimitInMB: "1024",
        awsRequestId: crypto.randomUUID(),
        logGroupName: `/aws/lambda/${functionName}`,
        logStreamName: "2026/[$LATEST]/local",
        getRemainingTimeInMillis: () => 30_000,
        callbackWaitsForEmptyEventLoop: false,
      };

      const result = await handler(event, fakeContext);

      const headers = new Headers();
      for (const [k, v] of Object.entries(result.headers ?? {})) headers.set(k, String(v));
      for (const cookie of result.cookies ?? []) headers.append("set-cookie", cookie);

      const body = result.body
        ? result.isBase64Encoded
          ? Buffer.from(result.body, "base64")
          : result.body
        : null;

      return new Response(body, { status: result.statusCode ?? 200, headers });
    },
  });

  localServers.push(server);
  return `http://localhost:${server.port}`;
}

export function buildApp(app: "basic" | "streaming", env: Record<string, string> = {}) {
  // --bun ensures Bun's native runtime is used, required for the bun.ts adapter (Bun.build)
  const result = spawnSync("bun", ["--bun", "run", "build"], {
    cwd: join(examplesDir, app),
    env: { ...process.env, ...env },
    stdio: "inherit",
  });
  if (result.status !== 0) {
    throw new Error(`SvelteKit build failed for examples/${app}`);
  }
}

export function cdkDeploy(timestamp: string, stacks?: Array<string>) {
  const result = spawnSync(
    "bunx",
    [
      "cdk",
      "deploy",
      ...(stacks ?? ["--all"]),
      "--concurrency",
      "5",
      "--require-approval",
      "never",
      "--outputs-file",
      "outputs.json",
    ],
    {
      cwd: infraDir,
      env: { ...process.env, INTEG_TIMESTAMP: timestamp },
      stdio: "inherit",
    },
  );
  if (result.status !== 0) {
    throw new Error("CDK deploy failed");
  }
}

/** Deletes the stacks of one run in parallel, see `scripts/integ-cleanup.sh`. */
export function cdkDestroy(timestamp: string) {
  spawnSync("bash", [join(infraDir, "../../scripts/integ-cleanup.sh"), timestamp], {
    stdio: "inherit",
  });
}

/**
 * Runs the AWS CLI and returns parsed JSON output (or `undefined` for empty output).
 */
export function awsCli(args: Array<string>): unknown {
  const result = spawnSync("aws", [...args, "--output", "json"], { encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`aws ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim() === "" ? undefined : JSON.parse(result.stdout);
}

type KvsAdminEvent =
  | { op: "list" }
  | { op: "put"; key: string; value: string }
  | { op: "delete"; key: string };

/**
 * Reads or changes the CloudFront KeyValueStore through the test-only function of the stack.
 * The KeyValueStore data plane is not reachable from every machine, Lambda invoke is.
 */
export function kvsAdmin(functionName: string, event: KvsAdminEvent): Record<string, string> {
  const outFile = join(mkdtempSync(join(tmpdir(), "kvs-admin-")), "out.json");
  const result = awsCli([
    "lambda",
    "invoke",
    "--function-name",
    functionName,
    "--cli-binary-format",
    "raw-in-base64-out",
    "--payload",
    JSON.stringify(event),
    outFile,
  ]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape of the invoke response
  const { FunctionError } = result as { FunctionError?: string };
  const body = readFileSync(outFile, "utf8");
  if (FunctionError) {
    throw new Error(`KeyValueStore function failed: ${body}`);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- shape of the function result
  return JSON.parse(body) as Record<string, string>;
}
