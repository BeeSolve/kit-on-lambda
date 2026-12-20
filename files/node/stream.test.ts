import { expect, it, mock } from "bun:test";
import process from "node:process";

// awslambda is a Lambda runtime global; stub it for the test environment
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- stubbing a runtime-only global with simplified test fakes
(globalThis as unknown as Record<string, unknown>).awslambda = {
  streamifyResponse: (fn: unknown) => fn,
  HttpResponseStream: { from: (stream: unknown) => stream },
};

process.env.ORIGIN_TOKEN = "test-origin-token";

const respond = mock(async () => new Response("ok"));

void mock.module("SERVER", () => ({
  server: {
    async init() {},
    respond,
  },
}));

void mock.module("@sveltejs/kit/node", () => ({ createReadableStream: () => {} }));

const { handler } = await import("./stream.js");

function loadFresh(tag: string): Promise<{ handler: typeof handler }> {
  return import(`./stream.js?${tag}`);
}

it("exports handler as a function", () => {
  expect(typeof handler).toBe("function");
});

it("returns on a keep-active ping without writing to the stream or calling SvelteKit", async () => {
  const write = mock(() => {});
  const end = mock(() => {});

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keep-active pings arrive as a non-HTTP event payload
  const pingEvent = { $$keepActivePing$$: true } as unknown as Parameters<typeof handler>[0];

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the ping path never reads the context
  const context = {} as unknown as Parameters<typeof handler>[2];
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- minimal stream fake, the handler must not touch it
  const responseStream = { write, end } as unknown as Parameters<typeof handler>[1];

  await handler(pingEvent, responseStream, context);

  expect(respond).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(end).not.toHaveBeenCalled();
});

it("initializes without ORIGIN_TOKEN when the custom origin marker is set", async () => {
  delete process.env.ORIGIN_TOKEN;
  process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN = "true";

  try {
    const { handler: customOriginHandler } = await loadFresh("custom-origin");
    expect(typeof customOriginHandler).toBe("function");
  } finally {
    delete process.env.KIT_ON_LAMBDA_CUSTOM_ORIGIN;
    process.env.ORIGIN_TOKEN = "test-origin-token";
  }
});

it("throws at init when ORIGIN_TOKEN and the custom origin marker are both unset", async () => {
  delete process.env.ORIGIN_TOKEN;

  try {
    const error = await loadFresh("no-token").catch((caught: unknown) => caught);
    expect(String(error)).toContain("ORIGIN_TOKEN");
  } finally {
    process.env.ORIGIN_TOKEN = "test-origin-token";
  }
});
