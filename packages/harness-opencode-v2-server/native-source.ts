// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { V2NativeError as HarnessError } from "./native-failures.ts";
import { createHash } from "node:crypto";
import type { NativeSourceFact, NativeSourceViewFact } from "@otk/contract";

/** Native objects have no wire spelling after SDK decoding. Stable key order
 * makes snapshot and event projections inspect identically; arrays stay ordered. */
function stable(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
        : value,
  ) ?? "";
}
export function nativeSource(
  kind: string,
  value: unknown,
  payload?: string,
): NativeSourceFact {
  const source = stable(value),
    bytes = new TextEncoder().encode(source),
    limit = 16384;
  return {
    kind: `opencode-v2/${kind}`,
    revision: createHash("sha256").update(source).digest("hex"),
    preview: new TextDecoder().decode(bytes.subarray(0, limit), {
      stream: bytes.length > limit,
    }),
    bytes: bytes.length,
    truncated: bytes.length > limit,
    payload: payload ?? source,
  };
}
/** V2 owns its source reference format: the derivation origin and location. */
export interface V2SourceRef {
  origin: "message" | "request" | "inbox" | "record";
  id: string;
  path: string;
}
export function sourceRef(value: V2SourceRef): string {
  return "v2:" + btoa(JSON.stringify([value.origin, value.id, value.path]))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
export function parseSourceRef(ref: string): V2SourceRef {
  try {
    if (!ref.startsWith("v2:")) throw new Error();
    const [origin, id, path] = parseJson<
      [V2SourceRef["origin"], string, string]
    >(
      atob(ref.slice(3).replaceAll("-", "+").replaceAll("_", "/")),
    );
    if (
      !["message", "request", "inbox", "record"].includes(origin) ||
      typeof id !== "string" || !id || typeof path !== "string"
    ) throw new Error();
    return { origin, id, path };
  } catch {
    throw new TypeError("Invalid V2 source reference");
  }
}
const REQUEST = "request:";

type SourceOwner = { source?: NativeSourceFact };
type SourceCall = SourceOwner & {
  callID: string;
  children?: readonly SourceCall[];
};
type SourcePart = SourceOwner & {
  id: string;
  kind: string;
  call?: SourceCall;
  content?: boolean;
  data?: string;
};
type SourceMessage = SourceOwner & {
  role: string;
  parts: readonly SourcePart[];
};
type SourceItem = SourceMessage | SourcePart;
type SourceLocation = {
  path: string;
  owner: SourceOwner;
  part?: SourcePart;
};

function* callLocations(
  call: SourceCall,
  path: string,
): Generator<SourceLocation> {
  yield { path, owner: call };
  for (const child of call.children ?? []) {
    yield* callLocations(child, `${path}/${child.callID}`);
  }
}

function* partLocations(part: SourcePart): Generator<SourceLocation> {
  const path = `p:${part.id}`;
  yield { path, owner: part, part };
  if (part.kind === "tool" && part.call) {
    yield* callLocations(part.call, `${path}/c`);
  }
}

function* sourceLocations(value: SourceItem): Generator<SourceLocation> {
  if ("role" in value) {
    yield { path: "", owner: value };
    for (const part of value.parts) yield* partLocations(part);
  } else yield* partLocations(value);
}

/** Strip acquisition bodies while keeping exact external content when declared. */
export function referenceSources<T extends SourceItem>(
  value: T,
  ref: (path: string) => string,
): T {
  for (const { path, owner, part } of sourceLocations(value)) {
    const source = owner.source;
    if (!source) continue;
    if (part?.kind === "external") delete part.data;
    if (source.ref !== undefined) continue;
    owner.source = {
      kind: source.kind,
      ref: ref(path),
      ...(source.revision === undefined ? {} : { revision: source.revision }),
      ...(part?.kind === "external" && part.content &&
          source.payload !== undefined
        ? { payload: source.payload }
        : {}),
    };
  }
  return value;
}

/** View the exact selected native source location before the page is projected. */
export function sourceAt(
  value: SourceItem,
  path: string,
): NativeSourceViewFact | undefined {
  for (const location of sourceLocations(value)) {
    const source = location.owner.source;
    if (location.path !== path || source?.preview === undefined) continue;
    return {
      kind: source.kind,
      preview: source.preview,
      bytes: source.bytes ?? new TextEncoder().encode(source.preview).length,
      truncated: !!source.truncated,
    };
  }
}

/** Loaded items reference the owner that can derive their source again. */
export function referenced<T extends SourceItem>(
  value: T,
  messageID: string,
): T {
  return referenceSources(value, (path) =>
    sourceRef(
      messageID.startsWith(REQUEST)
        ? { origin: "request", id: messageID.slice(REQUEST.length), path }
        : messageID.startsWith("record:")
        ? { origin: "record", id: messageID, path }
        : { origin: "message", id: messageID, path },
    ));
}
const sourceFailures = {
  reference: [
    "This source reference is no longer valid",
    "Reload the conversation, then open Source again",
  ],
  request: [
    "The retained request outcome no longer exists",
    "This record's source is no longer available",
  ],
  record: [
    "The retained lifecycle record no longer exists",
    "This record's source is no longer available",
  ],
  inbox: [
    "This queued item has left the inbox",
    "Its source is in the conversation once it is admitted",
  ],
  message: [
    "The native message for this record no longer exists",
    "This record's source is no longer available",
  ],
  item: [
    "The native message no longer contains this record",
    "This record's source is no longer available",
  ],
  unreachable: ["opencode is not reachable", "Retry"],
  read: ["opencode could not return the native message", "Retry"],
} as const;
/** V2 says why a Source read failed, in words a person can act on. */
export function sourceFailure(kind: keyof typeof sourceFailures): HarnessError {
  const [reason, recovery] = sourceFailures[kind];
  return new HarnessError(`source.${kind}`, reason, { reason, recovery });
}
