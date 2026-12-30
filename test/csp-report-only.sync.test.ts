import { describe, expect, it } from "bun:test";

import { NoSuchKey } from "@aws-sdk/client-s3";

import type { Changes, Store } from "../files/csp-report-only/sync.js";
import {
  applyBatches,
  planChanges,
  readPreviousPages,
  toBatches,
} from "../files/csp-report-only/sync.js";

const next = {
  base: "default-src 'self'",
  pages: { "/a.html": "sha256-a|", "/b.html": "sha256-b|" },
};

function plan(overrides: Partial<Parameters<typeof planChanges>[0]> = {}) {
  return planChanges({
    existing: new Map(),
    next,
    previous: {},
    enabled: true,
    ...overrides,
  });
}

const keys = (items: Array<{ Key: string }>) => items.map((item) => item.Key).sort();

describe("planChanges", () => {
  it("writes pages, base and the flag on create", () => {
    const changes = plan();

    expect(keys(changes.puts)).toEqual(["/a.html", "/b.html", "__base", "__flag"]);
    expect(changes.puts.find((item) => item.Key === "__flag")?.Value).toBe("on");
    expect(changes.deletes).toEqual([]);
  });

  it("removes keys of neither build", () => {
    const changes = plan({
      existing: new Map([
        ["/stale.html", "x|"],
        ["/a.html", "sha256-a|"],
      ]),
    });

    expect(keys(changes.deletes)).toEqual(["/stale.html"]);
  });

  it("keeps keys of the previous build", () => {
    const changes = plan({
      existing: new Map([["/old.html", "x|"]]),
      previous: { "/old.html": "x|" },
    });

    expect(changes.deletes).toEqual([]);
  });

  it("skips unchanged values", () => {
    const changes = plan({
      existing: new Map([
        ["/a.html", "sha256-a|"],
        ["/b.html", "sha256-b|"],
        ["__base", next.base],
        ["__flag", "on"],
      ]),
      previousProperties: { enabled: true },
    });

    expect(changes).toEqual({ puts: [], deletes: [] });
  });

  it("keeps an operator flag unless enabled changed", () => {
    const existing = new Map([["__flag", "off"]]);

    const same = plan({ existing, previousProperties: { enabled: true } });
    const changed = plan({ existing, enabled: true, previousProperties: { enabled: false } });

    expect(same.puts.some((item) => item.Key === "__flag")).toBe(false);
    expect(changed.puts.find((item) => item.Key === "__flag")?.Value).toBe("on");
  });

  it("writes the flag when it is absent from an existing store", () => {
    const changes = plan({ previousProperties: { enabled: false }, enabled: false });

    expect(changes.puts.find((item) => item.Key === "__flag")?.Value).toBe("off");
  });

  it("writes the allow list on create and when it changes, otherwise leaves it", () => {
    const create = plan({ allowPrefixes: ["/docs/"] });
    const existing = new Map([
      ["__allow", '["/ops/"]'],
      ["__flag", "on"],
    ]);
    const same = plan({
      existing,
      allowPrefixes: ["/docs/"],
      previousProperties: { enabled: true, allowPrefixes: ["/docs/"] },
    });
    const changed = plan({
      existing,
      allowPrefixes: ["/new/"],
      previousProperties: { enabled: true, allowPrefixes: ["/docs/"] },
    });

    expect(create.puts.find((item) => item.Key === "__allow")?.Value).toBe('["/docs/"]');
    expect(same.puts.some((item) => item.Key === "__allow")).toBe(false);
    expect(changed.puts.find((item) => item.Key === "__allow")?.Value).toBe('["/new/"]');
  });

  it("removes the allow list when the prop is dropped", () => {
    const changes = plan({
      existing: new Map([["__allow", '["/docs/"]']]),
      previousProperties: { enabled: true, allowPrefixes: ["/docs/"] },
    });

    expect(keys(changes.deletes)).toEqual(["__allow"]);
  });

  it("never deletes other reserved keys", () => {
    const changes = plan({ existing: new Map([["__custom", "1"]]) });

    expect(changes.deletes).toEqual([]);
  });
});

function fakeStore(options: { conflicts?: number } = {}) {
  const calls: Array<{ etag: string; changes: Changes }> = [];
  let version = 0;
  let conflicts = options.conflicts ?? 0;
  const store: Store = {
    etag: async () => `etag-${version}`,
    list: async () => new Map(),
    update: async ({ etag, changes }) => {
      if (conflicts > 0) {
        conflicts--;
        version++;
        throw Object.assign(new Error("conflict"), { name: "ConflictException" });
      }
      if (etag !== `etag-${version}`) {
        throw new Error(`stale etag ${etag}`);
      }
      calls.push({ etag, changes });
      version++;
      return `etag-${version}`;
    },
  };
  return { store, calls };
}

function manyPuts(count: number): Changes {
  return {
    puts: Array.from({ length: count }, (_, index) => ({ Key: `/p${index}.html`, Value: "x|" })),
    deletes: [],
  };
}

describe("applyBatches", () => {
  it("sends at most 50 keys per call and chains the ETag", async () => {
    const { store, calls } = fakeStore();

    const count = await applyBatches({ store, changes: manyPuts(120) });

    expect(count).toBe(3);
    expect(calls.map((call) => call.changes.puts.length)).toEqual([50, 50, 20]);
    expect(calls.map((call) => call.etag)).toEqual(["etag-0", "etag-1", "etag-2"]);
  });

  it("counts deletes and puts together toward the 50 key limit", () => {
    const batches = toBatches({
      puts: manyPuts(30).puts,
      deletes: Array.from({ length: 30 }, (_, index) => ({ Key: `/d${index}.html` })),
    });

    expect(batches.map((batch) => batch.puts.length + batch.deletes.length)).toEqual([50, 10]);
  });

  it("splits batches that exceed 3 MB", () => {
    const value = "x".repeat(100_000);
    const puts = Array.from({ length: 40 }, (_, index) => ({ Key: `/p${index}`, Value: value }));

    const batches = toBatches({ puts, deletes: [] });

    expect(batches.map((batch) => batch.puts.length)).toEqual([31, 9]);
  });

  it("does not call the store when nothing changes", async () => {
    const { store, calls } = fakeStore();

    expect(await applyBatches({ store, changes: { puts: [], deletes: [] } })).toBe(0);
    expect(calls).toEqual([]);
  });

  it("refreshes the ETag and retries after a conflict", async () => {
    const { store, calls } = fakeStore({ conflicts: 1 });

    await applyBatches({ store, changes: manyPuts(2) });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.etag).toBe("etag-1");
  });

  it("gives up after the retries and rethrows other errors", async () => {
    const conflicting = fakeStore({ conflicts: 10 });
    const broken: Store = {
      etag: async () => "e",
      list: async () => new Map(),
      update: async () => {
        throw new Error("boom");
      },
    };

    const first = await applyBatches({
      store: conflicting.store,
      changes: manyPuts(1),
      retries: 2,
    }).catch((error: unknown) => error);
    const second = await applyBatches({ store: broken, changes: manyPuts(1) }).catch(
      (error: unknown) => error,
    );

    expect(first).toBeInstanceOf(Error);
    expect(second).toBeInstanceOf(Error);
    expect(first instanceof Error && first.message).toBe("conflict");
    expect(second instanceof Error && second.message).toBe("boom");
  });
});

describe("readPreviousPages", () => {
  it("returns the pages of the previous map", async () => {
    expect(await readPreviousPages(async () => next)).toEqual(next.pages);
  });

  it("treats a missing map as no previous build", async () => {
    const missing = new NoSuchKey({ message: "gone", $metadata: {} });
    expect(
      await readPreviousPages(async () => {
        throw missing;
      }),
    ).toEqual({});
  });

  it("rethrows other errors so the previous keys are not deleted", async () => {
    const failure = new Error("throttled");
    const error = await readPreviousPages(async () => {
      throw failure;
    }).catch((reason: unknown) => reason);
    expect(error).toBe(failure);
  });
});
