// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  ledgerDelivered,
  type OutboxID,
  type OutboxStatus,
  type PromptEvidence,
  requestRef,
  STORAGE_RECONCILIATION_BATCH,
  type StorageProbe,
  type StorageReconcileState,
} from "@otk/protocol";
import { type RequestRecord, Requests } from "@otk/store";
import { readExecution } from "../requests/policies.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";

const unavailable = { state: "unavailable" } as const;

export function storageProbes(params: Record<string, unknown>): StorageProbe[] {
  const probes = params.probes;
  if (!Array.isArray(probes) || probes.length > STORAGE_RECONCILIATION_BATCH) {
    throw new HarnessError(
      "params",
      "Invalid browser-state reconciliation batch",
    );
  }
  return probes.map(parseStorageProbe);
}

function parseStorageProbe(raw: unknown): StorageProbe {
  const row = object(raw);
  switch (row.kind) {
    case "session":
      return { kind: row.kind, sessionID: sessionID(row)! };
    case "prompt":
    case "outbox": {
      const messageID = text(row, "messageID")!;
      if (!/^msg_[a-zA-Z0-9]{20,40}$/.test(messageID)) {
        throw new HarnessError("params", "Invalid prompt message identity");
      }
      return { kind: row.kind, sessionID: sessionID(row)!, messageID };
    }
    case "intent": {
      const input = object(row.intent);
      const { clientID, key, window, origin } = requestRef({
        id: input.key,
        key: input.key,
        clientID: input.clientID,
        window: input.window ?? "00000000-0000-0000-0000-000000000000",
        origin: input.origin,
      });
      return {
        kind: row.kind,
        method: text(row, "method")!,
        intent: {
          clientID,
          key,
          ...(input.window === undefined ? {} : { window }),
          ...(origin === undefined ? {} : { origin }),
        },
      };
    }
    default:
      throw new HarnessError("params", "Invalid persisted record identity");
  }
}

/** The state of an intent is visible only through its authenticated receipt key. */
export function reconcileIntentReceipt(
  probe: Extract<StorageProbe, { kind: "intent" }>,
  receipt: RequestRecord | undefined,
  hasLiveWindow?: EvidenceSources["hasLiveWindow"],
): StorageReconcileState {
  const { window, origin } = probe.intent;
  if (!receipt) {
    return window !== undefined && hasLiveWindow?.(window)
      ? { state: "absent", inputRequired: true }
      : { state: "absent" };
  }
  if (
    receipt.method !== probe.method ||
    receipt.client_id !== probe.intent.clientID ||
    receipt.intent_key !== probe.intent.key ||
    window !== undefined && window !== receipt.window_id ||
    origin !== undefined && origin !== receipt.origin
  ) return { state: "unknown" };
  if (receipt.state === "succeeded") return { state: "settled" };
  if (receipt.state === "released") return { state: "refused" };
  if (receipt.state === "failed") {
    return {
      state: receipt.error_code === "native.unknown" ? "unknown" : "refused",
    };
  }
  return { state: "current" };
}

interface EvidenceSources {
  receipt(clientID: string, key: string): RequestRecord | undefined;
  hasLiveWindow?(id: string): boolean;
  session(id: string): Promise<SessionEvidence>;
  outbox(id: OutboxID): OutboxStatus | null;
  prompt(id: OutboxID): Promise<PromptEvidence>;
}

type SessionEvidence =
  | "exists"
  | "orphan"
  | "unavailable"
  | "deleted"
  | "unconfirmed";

export async function reconcileStorageBatch(
  probes: readonly StorageProbe[],
  read: EvidenceSources,
): Promise<StorageReconcileState[]> {
  const sessions = new Map<
    string,
    Awaited<ReturnType<EvidenceSources["session"]>>
  >();
  const result: StorageReconcileState[] = [];
  for (const probe of probes) {
    if (probe.kind === "intent") {
      result.push(
        reconcileIntentReceipt(
          probe,
          read.receipt(probe.intent.clientID, probe.intent.key),
          read.hasLiveWindow,
        ),
      );
      continue;
    }
    let session = sessions.get(probe.sessionID);
    if (!session) {
      session = await read.session(probe.sessionID);
      sessions.set(probe.sessionID, session);
    }
    if (session !== "exists") {
      result.push(
        session === "deleted"
          ? { state: "orphan", tombstone: true }
          : { state: session },
      );
    } else if (probe.kind === "session") {
      result.push({ state: "current" });
    } else {
      const known = read.outbox(probe);
      if (known) {
        result.push(
          ledgerDelivered(known.state)
            ? { state: "settled" }
            : { state: "current", outbox: known },
        );
        continue;
      }
      if (probe.kind === "outbox") {
        result.push({ state: "absent" });
        continue;
      }
      const native = await read.prompt(probe);
      // An enqueue admitted during native I/O has newer authority.
      const current = read.outbox(probe);
      if (current) {
        result.push(
          ledgerDelivered(current.state)
            ? { state: "settled" }
            : { state: "current", outbox: current },
        );
      } else if (native.state === "present") {
        result.push({
          state: native.receipt.state === "queued" ? "current" : "settled",
        });
      } else {
        result.push(
          native.state === "absent"
            ? { state: "absent" }
            : native.state === "unsupported"
            ? { state: "unknown" }
            : unavailable,
        );
      }
    }
  }
  return result;
}

export function registerStorageReconciliation(
  rpc: RpcRegistry,
  outbox: Pick<EvidenceSources, "outbox"> & {
    prompt(id: OutboxID, signal?: AbortSignal): Promise<PromptEvidence>;
  },
  receipts: Pick<Requests, "get"> = new Requests(rpc.context.directStore()),
) {
  rpc.register("storage.reconcile", {
    params: storageProbes,
    execution: readExecution(() => ({})),
    handler(ctx, probes) {
      const execution = ctx.execution;
      const principal = execution?.principal;
      const signal = execution?.signal;
      const pending = reconcileStorageBatch(probes, {
        hasLiveWindow: execution?.hasLiveWindow,
        receipt(clientID, key) {
          return principal
            ? receipts.get({ principal, client_id: clientID, intent_key: key })
            : undefined;
        },
        session: (id) => lookupSession(ctx, id, signal),
        outbox: outbox.outbox,
        prompt: (id) => outbox.prompt(id, signal),
      });
      return execution?.wait?.(pending) ?? pending;
    },
  });
}

async function lookupSession(
  ctx: RpcContext,
  id: string,
  signal?: AbortSignal,
): Promise<SessionEvidence> {
  if (ctx.sessionMetadata?.(id)?.deleted) return "deleted";
  try {
    const target = ctx.sessionTarget(id);
    if (target.available === false) return "unavailable";
    const rows = await ctx.sessionReads.identities([id], signal);
    if (ctx.sessionMetadata?.(id)?.deleted) return "deleted";
    if (
      target.historyPending &&
      (!ctx.sessionMetadata?.(id) || !rows.some((row) => row.id === id))
    ) return "unconfirmed";
    return rows.some((row) => row.id === id) ? "exists" : "orphan";
  } catch {
    signal?.throwIfAborted();
    return "unavailable";
  }
}
