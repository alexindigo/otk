// SPDX-License-Identifier: LGPL-3.0-only
import {
  isSessionID,
  OperationFailure,
  type RagAskInput,
  type RagHit,
  type RagKind,
  type RagReadInput,
  type RagSearchInput,
  type RagStatus,
} from "@otk/protocol";
import {
  type RagAdapter,
  RagError,
  type RagErrorCode,
  type RagHit as AdapterHit,
} from "@otk/rag-contract";
import type { OwnershipMap } from "../index/ownership.ts";
import { readExecution } from "../requests/policies.ts";
import { object, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";

const unconfigured: RagStatus = {
  state: "unconfigured",
  capabilities: {
    sessions: false,
    notes: false,
    documents: false,
    logs: false,
    projectScope: false,
    ask: false,
  },
};

const errorFacts: Record<RagErrorCode, {
  outcome: OperationFailure["outcome"];
  reason: string;
}> = {
  invalid: {
    outcome: "rejected",
    reason: "The knowledge search input is invalid.",
  },
  unsupported: {
    outcome: "rejected",
    reason: "This knowledge index does not support that request.",
  },
  unavailable: {
    outcome: "unavailable",
    reason: "The knowledge index is unavailable.",
  },
  busy: {
    outcome: "unavailable",
    reason: "The knowledge index is busy. Try again.",
  },
  "not-found": {
    outcome: "rejected",
    reason: "This passage is no longer in the index.",
  },
  timeout: {
    outcome: "unavailable",
    reason: "The knowledge index took too long to reply.",
  },
  "invalid-response": {
    outcome: "unavailable",
    reason: "The knowledge index returned an invalid response.",
  },
};

function ragFailure(code: RagErrorCode): OperationFailure {
  const { outcome, reason } = errorFacts[code];
  return new OperationFailure(outcome, `rag.${code}`, undefined, { reason });
}

type ResolveSession = (nativeID: string) => string | undefined;

/** Positive ownership of one exact qualified address is the only open witness. */
export function resolveRagSession(
  nativeID: string,
  codes: Iterable<string>,
  owners: Pick<OwnershipMap, "get">,
): string | undefined {
  let resolved: string | undefined;
  for (const code of new Set(codes)) {
    const candidate = `${code}-${nativeID}`;
    if (!isSessionID(candidate) || !owners.get(candidate)) continue;
    if (resolved !== undefined) return;
    resolved = candidate;
  }
  return resolved;
}

function publicHit(hit: AdapterHit, resolveSession?: ResolveSession): RagHit {
  const { nativeSessionID, session: _session, ...wire } = hit;
  const sessionID = hit.kind === "session" && nativeSessionID
    ? resolveSession?.(nativeSessionID)
    : undefined;
  return isSessionID(sessionID) ? { ...wire, session: { sessionID } } : wire;
}

function validKind(value: unknown): value is RagKind {
  return value === "session" || value === "note" || value === "document" ||
    value === "log";
}

function filters(
  raw: Record<string, unknown>,
): Pick<RagSearchInput, "kinds" | "scope"> {
  const kinds = raw.kinds;
  if (
    kinds !== undefined &&
    (!Array.isArray(kinds) || kinds.length > 4 || !kinds.every(validKind))
  ) throw ragFailure("invalid");
  const scope = raw.scope === undefined
    ? undefined
    : { projectID: text(object(raw.scope), "projectID")! };
  return { kinds, scope };
}

function searchParams(raw: Record<string, unknown>): RagSearchInput {
  const limit = raw.limit;
  if (
    limit !== undefined &&
    (typeof limit !== "number" || !Number.isFinite(limit))
  ) {
    throw ragFailure("invalid");
  }
  return {
    query: text(raw, "query")!,
    cursor: text(raw, "cursor", true),
    limit,
    ...filters(raw),
  };
}

function readParams(raw: Record<string, unknown>): RagReadInput {
  return { ref: text(raw, "ref")!, cursor: text(raw, "cursor", true) };
}

function askParams(raw: Record<string, unknown>): RagAskInput {
  return { question: text(raw, "question")!, ...filters(raw) };
}

async function readRag<T>(
  ctx: RpcContext,
  adapter: RagAdapter | undefined,
  run: (adapter: RagAdapter, signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!adapter) {
    throw new OperationFailure("rejected", "rag.unconfigured", undefined, {
      reason: "Knowledge search is not configured on this OTK server.",
    });
  }
  const execution = ctx.execution;
  try {
    execution?.signal.throwIfAborted();
    const response = run(adapter, execution?.signal);
    return await (execution?.wait?.(response) ?? response);
  } catch (cause) {
    execution?.signal.throwIfAborted();
    throw ragFailure(cause instanceof RagError ? cause.code : "unavailable");
  }
}

export function registerRag(
  rpc: RpcRegistry,
  adapter: RagAdapter | undefined,
  resolveSession?: ResolveSession,
): void {
  rpc.register("rag.status", {
    params: () => ({}),
    execution: readExecution(() => ({})),
    handler(ctx) {
      return adapter
        ? readRag(ctx, adapter, (current, signal) => current.status(signal))
        : unconfigured;
    },
  });
  rpc.register("rag.search", {
    params: searchParams,
    execution: readExecution(() => ({})),
    async handler(ctx, params) {
      const result = await readRag(
        ctx,
        adapter,
        (current, signal) => current.search(params, signal),
      );
      return {
        ...result,
        hits: result.hits.map((hit) => publicHit(hit, resolveSession)),
      };
    },
  });
  rpc.register("rag.read", {
    params: readParams,
    execution: readExecution(() => ({})),
    handler(ctx, params) {
      return readRag(
        ctx,
        adapter,
        (current, signal) => current.read(params, signal),
      );
    },
  });
  rpc.register("rag.ask", {
    params: askParams,
    execution: readExecution(() => ({})),
    async handler(ctx, params) {
      const result = await readRag(ctx, adapter, (current, signal) => {
        if (!current.ask) {
          throw new RagError("unsupported", "Ask is not supported.");
        }
        return current.ask(params, signal);
      });
      return {
        ...result,
        citations: result.citations.map(({ id, hit }) => ({
          id,
          hit: publicHit(hit, resolveSession),
        })),
      };
    },
  });
}
