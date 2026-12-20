import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import process from "node:process";

import { getAwsContext, getAwsEvent } from "@beesolve/lambda-fetch-api";
import type {
  APIGatewayProxyEvent,
  APIGatewayProxyEventV2,
  APIGatewayProxyResult,
  APIGatewayProxyStructuredResultV2,
  Context as LambdaContext,
} from "aws-lambda";

type Context = Omit<LambdaContext, "done" | "succeed" | "fail">;

const originToken = "test-origin-token";

let originalToken: string | undefined;

const mockRespond = mock(
  async (_req: Request, _opts: { getClientAddress(): string }) =>
    new Response("ok", { headers: { "content-type": "text/plain" } }),
);

void mock.module("SERVER", () => ({
  server: {
    async init() {},
    respond: mockRespond,
  },
}));

void mock.module("@sveltejs/kit/node", () => ({ createReadableStream: () => {} }));

const { handler } = await import("./handler.js");

function loadFresh(tag: string): Promise<{ handler: typeof handler }> {
  return import(`./handler.js?${tag}`);
}

function makeV1Event(overrides: Partial<APIGatewayProxyEvent> = {}): APIGatewayProxyEvent {
  return {
    httpMethod: "GET",
    path: "/",
    resource: "/",
    headers: { host: "example.com", "x-origin-token": originToken },
    multiValueHeaders: {},
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    pathParameters: null,
    stageVariables: null,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- empty requestContext stub; the handler under test never reads it
    requestContext: {} as APIGatewayProxyEvent["requestContext"],
    body: null,
    isBase64Encoded: false,
    ...overrides,
  };
}

function makeV2Event(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/",
    rawQueryString: "",
    headers: { host: "example.com", "x-origin-token": originToken },
    requestContext: {
      accountId: "123456789",
      apiId: "test",
      domainName: "example.com",
      domainPrefix: "test",
      http: {
        method: "GET",
        path: "/",
        protocol: "HTTP/1.1",
        sourceIp: "1.2.3.4",
        userAgent: "test",
      },
      requestId: "test-request-id",
      routeKey: "$default",
      stage: "$default",
      time: "01/Jan/2024:00:00:00 +0000",
      timeEpoch: 0,
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

function makeContext(overrides: Partial<Context> = {}): Context {
  return {
    functionName: "test-function",
    functionVersion: "$LATEST",
    invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789:function:test",
    memoryLimitInMB: "128",
    awsRequestId: "test-request-id",
    logGroupName: "/aws/lambda/test",
    logStreamName: "2024/01/01/[$LATEST]test",
    getRemainingTimeInMillis: () => 5000,
    callbackWaitsForEmptyEventLoop: false,
    ...overrides,
  };
}

// The handler returns a union of the v1 and v2 result shapes. Each test knows
// which event shape it sent, so these helpers narrow the result to the matching
// arm at a single audited point instead of scattering assertions across tests.
type HandlerResult = Awaited<ReturnType<typeof handler>>;

function asV1Result(result: HandlerResult): APIGatewayProxyResult {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test sent a v1 event, so the result is the v1 arm
  return result as APIGatewayProxyResult;
}

function asV2Result(result: HandlerResult): APIGatewayProxyStructuredResultV2 {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test sent a v2 event, so the result is the v2 structured arm
  return result as APIGatewayProxyStructuredResultV2;
}

describe("node handler", () => {
  beforeEach(() => {
    originalToken = process.env.ORIGIN_TOKEN;
    process.env.ORIGIN_TOKEN = originToken;
    mockRespond.mockReset();
    mockRespond.mockImplementation(
      async () => new Response("ok", { headers: { "content-type": "text/plain" } }),
    );
  });

  afterEach(() => {
    delete process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN;
    if (originalToken == null) {
      delete process.env.ORIGIN_TOKEN;
      return;
    }
    process.env.ORIGIN_TOKEN = originalToken;
  });

  describe("v1 event", () => {
    it("returns the response status code", async () => {
      mockRespond.mockImplementation(async () => new Response("not found", { status: 404 }));

      const result = asV1Result(await handler(makeV1Event(), makeContext()));

      expect(result.statusCode).toBe(404);
    });

    it("returns response headers", async () => {
      mockRespond.mockImplementation(
        async () =>
          new Response("ok", {
            headers: { "content-type": "text/plain", "x-custom": "value" },
          }),
      );

      const result = asV1Result(await handler(makeV1Event(), makeContext()));

      expect(result.headers?.["content-type"]).toBe("text/plain");
      expect(result.headers?.["x-custom"]).toBe("value");
    });

    it("routes set-cookie to multiValueHeaders, not headers", async () => {
      mockRespond.mockImplementation(async () => {
        const res = new Response("ok");
        res.headers.append("set-cookie", "sessionId=abc; Path=/");
        res.headers.append("set-cookie", "theme=dark; Path=/");
        return res;
      });

      const result = asV1Result(await handler(makeV1Event(), makeContext()));

      expect(result.headers?.["set-cookie"]).toBeUndefined();
      expect(result.multiValueHeaders?.["set-cookie"]).toEqual([
        "sessionId=abc; Path=/",
        "theme=dark; Path=/",
      ]);
    });

    it("returns text body as a plain string", async () => {
      mockRespond.mockImplementation(
        async () => new Response("hello world", { headers: { "content-type": "text/plain" } }),
      );

      const result = asV1Result(await handler(makeV1Event(), makeContext()));

      expect(result.body).toBe("hello world");
      expect(result.isBase64Encoded).toBeUndefined();
    });

    it("base64-encodes binary responses", async () => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
      mockRespond.mockImplementation(
        async () => new Response(bytes, { headers: { "content-type": "image/png" } }),
      );

      const result = asV1Result(await handler(makeV1Event(), makeContext()));

      expect(result.isBase64Encoded).toBe(true);
      expect(result.body).toBe(Buffer.from(bytes).toString("base64"));
    });
  });

  describe("v2 event", () => {
    it("returns the response status code", async () => {
      mockRespond.mockImplementation(async () => new Response(null, { status: 204 }));

      const result = asV2Result(await handler(makeV2Event(), makeContext()));

      expect(result.statusCode).toBe(204);
    });

    it("routes set-cookie to cookies array, not headers", async () => {
      mockRespond.mockImplementation(async () => {
        const res = new Response("ok");
        res.headers.append("set-cookie", "sessionId=abc; Path=/");
        return res;
      });

      const result = asV2Result(await handler(makeV2Event(), makeContext()));

      expect(result.headers?.["set-cookie"]).toBeUndefined();
      expect(result.cookies).toEqual(["sessionId=abc; Path=/"]);
    });

    it("base64-encodes binary responses", async () => {
      const bytes = new Uint8Array([0x47, 0x49, 0x46]);
      mockRespond.mockImplementation(
        async () => new Response(bytes, { headers: { "content-type": "image/gif" } }),
      );

      const result = asV2Result(await handler(makeV2Event(), makeContext()));

      expect(result.isBase64Encoded).toBe(true);
      expect(result.body).toBe(Buffer.from(bytes).toString("base64"));
    });
  });

  describe("client address", () => {
    it("passes x-forwarded-for as the client address", async () => {
      let capturedAddress = "";
      mockRespond.mockImplementation(async (_req, opts) => {
        capturedAddress = opts.getClientAddress();
        return new Response("ok");
      });

      await handler(
        makeV2Event({
          headers: {
            host: "example.com",
            "x-forwarded-for": "1.2.3.4",
            "x-origin-token": originToken,
          },
        }),
        makeContext(),
      );

      expect(capturedAddress).toBe("1.2.3.4");
    });

    it("returns empty string when x-forwarded-for is absent", async () => {
      let capturedAddress = "sentinel";
      mockRespond.mockImplementation(async (_req, opts) => {
        capturedAddress = opts.getClientAddress();
        return new Response("ok");
      });

      await handler(makeV2Event(), makeContext());

      expect(capturedAddress).toBe("");
    });
  });

  describe("AWS context access", () => {
    it("makes the event accessible via getAwsEvent() inside the handler", async () => {
      let capturedEvent: unknown;
      mockRespond.mockImplementation(async () => {
        capturedEvent = getAwsEvent();
        return new Response("ok");
      });

      const event = makeV2Event();
      await handler(event, makeContext());

      expect(capturedEvent).toBe(event);
    });

    it("makes the Lambda context accessible via getAwsContext() inside the handler", async () => {
      let capturedContext: unknown;
      mockRespond.mockImplementation(async () => {
        capturedContext = getAwsContext();
        return new Response("ok");
      });

      const context = makeContext();
      await handler(makeV2Event(), context);

      expect(capturedContext).toBe(context);
    });
  });

  describe("keep-active", () => {
    it("short-circuits keep-active pings without rendering", async () => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keep-active pings arrive as a non-HTTP event payload
      const pingEvent = { $$keepActivePing$$: true } as unknown as APIGatewayProxyEventV2;

      const result = await handler(pingEvent, makeContext());

      expect(result).toBeUndefined();
      expect(mockRespond).not.toHaveBeenCalled();
    });
  });

  describe("origin token", () => {
    it("rejects requests without a valid origin token", async () => {
      const result = asV2Result(
        await handler(makeV2Event({ headers: { host: "example.com" } }), makeContext()),
      );

      expect(result.statusCode).toBe(403);
      expect(mockRespond).not.toHaveBeenCalled();
    });

    it("passes requests with a matching origin token", async () => {
      const result = asV2Result(await handler(makeV2Event(), makeContext()));

      expect(result.statusCode).toBe(200);
      expect(mockRespond).toHaveBeenCalled();
    });

    it("passes requests through when ORIGIN_TOKEN is unset and the custom origin marker is set", async () => {
      delete process.env.ORIGIN_TOKEN;
      process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN = "true";

      const { handler: customOriginHandler } = await loadFresh("custom-origin");
      const result = asV2Result(
        await customOriginHandler(makeV2Event({ headers: { host: "example.com" } }), makeContext()),
      );

      expect(result.statusCode).toBe(200);
      expect(mockRespond).toHaveBeenCalled();
    });

    it("enforces ORIGIN_TOKEN when both ORIGIN_TOKEN and the custom origin marker are set", async () => {
      process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN = "true";

      const { handler: protectedHandler } = await loadFresh("custom-origin-protected");
      const result = asV2Result(
        await protectedHandler(makeV2Event({ headers: { host: "example.com" } }), makeContext()),
      );

      expect(result.statusCode).toBe(403);
      expect(mockRespond).not.toHaveBeenCalled();
    });

    it("throws at init when ORIGIN_TOKEN and the custom origin marker are both unset", async () => {
      delete process.env.ORIGIN_TOKEN;

      const error = await loadFresh("no-token").catch((caught: unknown) => caught);

      expect(String(error)).toContain("ORIGIN_TOKEN");
    });
  });
});
