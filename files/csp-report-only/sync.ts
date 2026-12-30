// The CloudFront KeyValueStore data plane needs SigV4a. The Lambda runtime SDK has no
// implementation, so this import is bundled in by build.ts.
import "@aws-sdk/signature-v4a";
import {
  CloudFrontKeyValueStoreClient,
  DescribeKeyValueStoreCommand,
  ListKeysCommand,
  UpdateKeysCommand,
} from "@aws-sdk/client-cloudfront-keyvaluestore";
import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import type { CloudFormationCustomResourceEvent } from "aws-lambda";

/**
 * Custom resource that keeps the CloudFront KeyValueStore in line with `csp-report-only.json`.
 * It never removes entries of the previous build (the store holds at most two builds, like the
 * asset bucket, see ADR 010) and never overwrites an operator's `__flag`.
 */

export type ReportOnlyMap = { base: string; pages: Record<string, string> };

export type Properties = {
  mapBucket: string;
  mapKey: string;
  enabled: boolean;
  allowPrefixes?: Array<string>;
};

export type PlanInput = {
  /** All entries in the store. */
  existing: Map<string, string>;
  next: ReportOnlyMap;
  /** Pages of the previous deployment, empty on create. */
  previous: Record<string, string>;
  enabled: boolean;
  allowPrefixes?: Array<string>;
  /** Properties of the previous deployment, undefined on create. */
  previousProperties?: Pick<Properties, "enabled" | "allowPrefixes">;
};

export type Changes = {
  puts: Array<{ Key: string; Value: string }>;
  deletes: Array<{ Key: string }>;
};

export const maxBatchKeys = 50;
export const maxBatchBytes = 3 * 1024 * 1024;

const reserved = "__";

export function planChanges(input: PlanInput): Changes {
  const { existing, next, previous, enabled, allowPrefixes, previousProperties } = input;

  const desired = new Map<string, string>(Object.entries(next.pages));
  desired.set("__base", next.base);

  const flagChanged = previousProperties == null || previousProperties.enabled !== enabled;
  if (flagChanged || !existing.has("__flag")) {
    desired.set("__flag", enabled ? "on" : "off");
  }

  const allowJson = allowPrefixes == null ? undefined : JSON.stringify(allowPrefixes);
  const previousAllowJson =
    previousProperties?.allowPrefixes == null
      ? undefined
      : JSON.stringify(previousProperties.allowPrefixes);
  const allowChanged = previousProperties == null || previousAllowJson !== allowJson;
  if (allowJson != null && (allowChanged || !existing.has("__allow"))) {
    desired.set("__allow", allowJson);
  }

  const puts: Changes["puts"] = [];
  for (const [Key, Value] of desired) {
    if (existing.get(Key) !== Value) {
      puts.push({ Key, Value });
    }
  }

  const deletes: Changes["deletes"] = [];
  for (const Key of existing.keys()) {
    if (Key.startsWith(reserved)) {
      if (Key === "__allow" && allowJson == null && allowChanged) {
        deletes.push({ Key });
      }
      continue;
    }
    if (!(Key in next.pages) && !(Key in previous)) {
      deletes.push({ Key });
    }
  }
  return { puts, deletes };
}

export type Store = {
  etag(): Promise<string>;
  list(): Promise<Map<string, string>>;
  update(input: { etag: string; changes: Changes }): Promise<string>;
};

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

export function toBatches(changes: Changes): Array<Changes> {
  const batches: Array<Changes> = [];
  let current: Changes = { puts: [], deletes: [] };
  let bytes = 0;
  const flush = () => {
    if (current.puts.length + current.deletes.length > 0) {
      batches.push(current);
    }
    current = { puts: [], deletes: [] };
    bytes = 0;
  };
  const add = (size: number, push: () => void) => {
    if (
      current.puts.length + current.deletes.length >= maxBatchKeys ||
      bytes + size > maxBatchBytes
    ) {
      flush();
    }
    push();
    bytes += size;
  };
  // Deletes first so a run that dies early frees room before adding keys.
  for (const item of changes.deletes) {
    add(byteLength(item.Key), () => current.deletes.push(item));
  }
  for (const item of changes.puts) {
    add(byteLength(item.Key) + byteLength(item.Value), () => current.puts.push(item));
  }
  flush();
  return batches;
}

function required(value: string | undefined, name: string): string {
  if (value == null) {
    throw new Error(`KeyValueStore response is missing ${name}`);
  }
  return value;
}

function isConflict(error: unknown): boolean {
  const name = error instanceof Error ? error.name : undefined;
  return name === "ConflictException" || name === "PreconditionFailedException";
}

export async function applyBatches(props: {
  store: Store;
  changes: Changes;
  retries?: number;
}): Promise<number> {
  const { store, changes, retries = 3 } = props;
  const batches = toBatches(changes);
  if (batches.length === 0) {
    return 0;
  }
  let etag = await store.etag();
  for (const batch of batches) {
    for (let attempt = 0; ; attempt++) {
      try {
        etag = await store.update({ etag, changes: batch });
        break;
      } catch (error) {
        if (!isConflict(error) || attempt >= retries) {
          throw error;
        }
        etag = await store.etag();
      }
    }
  }
  return batches.length;
}

export function createStore(storeArn: string): Store {
  const client = new CloudFrontKeyValueStoreClient({ region: "us-east-1" });
  return {
    async etag() {
      const result = await client.send(new DescribeKeyValueStoreCommand({ KvsARN: storeArn }));
      return required(result.ETag, "ETag");
    },
    async list() {
      const items = new Map<string, string>();
      let NextToken: string | undefined;
      do {
        const result = await client.send(new ListKeysCommand({ KvsARN: storeArn, NextToken }));
        for (const item of result.Items ?? []) {
          items.set(required(item.Key, "Key"), required(item.Value, "Value"));
        }
        NextToken = result.NextToken;
      } while (NextToken != null);
      return items;
    },
    async update({ etag, changes }) {
      const result = await client.send(
        new UpdateKeysCommand({
          KvsARN: storeArn,
          IfMatch: etag,
          Puts: changes.puts.length > 0 ? changes.puts : undefined,
          Deletes: changes.deletes.length > 0 ? changes.deletes : undefined,
        }),
      );
      return required(result.ETag, "ETag");
    },
  };
}

async function readMap(props: { bucket: string; key: string }): Promise<ReportOnlyMap> {
  const s3 = new S3Client({});
  const result = await s3.send(new GetObjectCommand({ Bucket: props.bucket, Key: props.key }));
  const parsed = JSON.parse((await result.Body?.transformToString()) ?? "{}");
  return { base: String(parsed.base ?? ""), pages: parsed.pages ?? {} };
}

/**
 * Pages of the previous build. Only a missing map (first deployment, garbage-collected asset)
 * means "no previous build". Any other error must fail the resource, because treating it as
 * empty would delete the keys of the previous build.
 */
export async function readPreviousPages(
  read: () => Promise<ReportOnlyMap>,
): Promise<Record<string, string>> {
  try {
    return (await read()).pages;
  } catch (error) {
    if (error instanceof NoSuchKey) {
      return {};
    }
    throw error;
  }
}

function parseProperties(raw: Record<string, unknown>): Properties {
  return {
    mapBucket: String(raw.MapBucket),
    mapKey: String(raw.MapKey),
    enabled: String(raw.Enabled) === "true",
    allowPrefixes: Array.isArray(raw.AllowPrefixes) ? raw.AllowPrefixes.map(String) : undefined,
  };
}

export async function handler(event: CloudFormationCustomResourceEvent) {
  const storeArn = String(event.ResourceProperties.StoreArn);
  if (event.RequestType === "Delete") {
    return { PhysicalResourceId: storeArn };
  }

  const properties = parseProperties(event.ResourceProperties);
  const next = await readMap({ bucket: properties.mapBucket, key: properties.mapKey });

  let previous: Record<string, string> = {};
  let previousProperties: Properties | undefined;
  if (event.RequestType === "Update") {
    const old = parseProperties(event.OldResourceProperties);
    previousProperties = old;
    previous = await readPreviousPages(() => readMap({ bucket: old.mapBucket, key: old.mapKey }));
  }

  const store = createStore(storeArn);
  const changes = planChanges({
    existing: await store.list(),
    next,
    previous,
    enabled: properties.enabled,
    allowPrefixes: properties.allowPrefixes,
    previousProperties,
  });
  const batches = await applyBatches({ store, changes });
  console.log(
    JSON.stringify({ puts: changes.puts.length, deletes: changes.deletes.length, batches }),
  );
  return { PhysicalResourceId: storeArn };
}
