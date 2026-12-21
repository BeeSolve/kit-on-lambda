import { createStore } from "../../../files/csp-report-only/sync.js";

type Event =
  | { op: "list" }
  | { op: "put"; key: string; value: string }
  | { op: "delete"; key: string };

/**
 * Test-only access to the CloudFront KeyValueStore of the stack, for the integration test.
 */
export async function handler(event: Event): Promise<Record<string, string>> {
  const store = createStore(process.env.STORE_ARN ?? "");
  if (event.op === "list") {
    return Object.fromEntries(await store.list());
  }
  const changes =
    event.op === "put"
      ? { puts: [{ Key: event.key, Value: event.value }], deletes: [] }
      : { puts: [], deletes: [{ Key: event.key }] };
  await store.update({ etag: await store.etag(), changes });
  return {};
}
