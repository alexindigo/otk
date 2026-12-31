// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { withHarnessFailure } from "../requests/harness-failure.ts";
import { type Harness, HarnessError } from "@otk/harness";
import {
  type HistoryAttachmentRef,
  type HistoryEntry,
  mergeHistory,
  OperationFailure,
} from "@otk/protocol";
import type { PromptLedgerStore } from "@otk/store";
import type { RpcRegistry, SessionTarget } from "../ws/registry.ts";
import { sessionID, text } from "../ws/params.ts";
import { readExecution } from "../requests/policies.ts";
import { capability, unsupported } from "./session-capability.ts";
import {
  historyOwnerPrefix as prefix,
  qualifyHistory,
} from "../index/session-history.ts";

function attachmentRoute(targets: SessionTarget[], ref: HistoryAttachmentRef) {
  if (targets.length === 1 && !ref.partID.startsWith(prefix)) {
    return { target: targets[0], native: ref };
  }
  let pair: unknown;
  if (ref.partID.startsWith(prefix)) {
    try {
      pair = parseJson(ref.partID.slice(prefix.length));
    } catch { /* reject below */ }
  }
  if (
    Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string" &&
    typeof pair[1] === "string" && pair[1]
  ) {
    const target = targets.find(({ sessionAdmission }) =>
      sessionAdmission?.instanceID === pair[0]
    );
    if (target?.sessionAdmission?.active()) {
      return { target, native: { ...ref, partID: pair[1] } };
    }
  }
  throw new OperationFailure(
    "rejected",
    "session.owner",
    new Error(
      `No available owner for history attachment ${ref.messageID}/${ref.partID}`,
    ),
    {
      reason:
        "The original harness for this attachment is unavailable. Recall the prompt again.",
    },
  );
}

/** Filter exact plugin identities, never identical human text. */
export function humanPromptHistory(
  entries: HistoryEntry[],
  origins?: Pick<PromptLedgerStore, "originsByMessageIDs">,
): HistoryEntry[] {
  if (!origins) return entries;
  const byID = origins.originsByMessageIDs(
    entries.flatMap(({ messageID }) => messageID ? [messageID] : []),
  );
  return mergeHistory([
    entries.filter(({ messageID }) => !messageID || !byID.has(messageID)),
  ]);
}

export function register(
  rpc: RpcRegistry,
  standalone?: Harness,
  origins?: Pick<PromptLedgerStore, "originsByMessageIDs">,
): void {
  if (standalone && !standalone.capabilities.history) return;
  rpc.register("history.prompt", {
    legacyCapability: "history",
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
      resource: "prompt-history",
    })),
    params: (p) => ({
      sessionID: sessionID(p)!,
      messageID: text(p, "messageID")!,
    }),
    handler: async (ctx, p) => {
      if (origins?.originsByMessageIDs([p.messageID]).has(p.messageID)) {
        return null;
      }
      const target = ctx.sessionTarget(p.sessionID);
      const entry = await capability(target, "history").entry(
        p.sessionID,
        p.messageID,
        ctx.execution?.signal,
      );
      return entry
        ? qualifyHistory(target.sessionAdmission?.instanceID, entry)
        : null;
    },
  });
  rpc.register("history.list", {
    legacyCapability: "history",
    execution: readExecution(() => ({ resource: "prompt-history" })),
    params: () => undefined,
    handler: async (ctx) => {
      const view = ctx.request?.view?.();
      const directory = view?.directory ??
        (view?.selected
          ? ctx.sessionMetadata?.(view.selected)?.directory ??
            await ctx.sessionDirectory(view.selected)
          : undefined);
      // An unopened/discovered project is never an implicit history source.
      if (ctx.request && !directory) return [];
      const targets = ctx.instanceTargets();
      const signal = ctx.execution?.signal;
      if (targets.length === 1) {
        const target = targets[0];
        return humanPromptHistory(
          (await capability(target, "history").listHistory(
            signal,
            directory,
          )).map((entry) =>
            qualifyHistory(target.sessionAdmission?.instanceID, entry)
          ),
          origins,
        );
      }
      const readers = targets.flatMap((target) => {
        const history = target.harness.capabilities.history;
        return history && target.available !== false &&
            target.sessionAdmission!.active()
          ? [
            async () =>
              (await withHarnessFailure(
                target.sessionAdmission?.instanceID,
                () => history.listHistory(signal, directory),
              )).map((entry) =>
                qualifyHistory(target.sessionAdmission?.instanceID, entry)
              ),
          ]
          : [];
      });
      if (!readers.length) unsupported("history.list");
      return mergeHistory(
        await Promise.all(
          readers.map(async (read) =>
            humanPromptHistory(await read(), origins)
          ),
        ),
      );
    },
  });
  rpc.register("history.attachments", {
    legacyCapability: "history",
    execution: readExecution((refs: HistoryAttachmentRef[]) => ({
      resource: JSON.stringify(refs),
    })),
    params: (p) => {
      if (!Array.isArray(p.refs)) {
        throw new HarnessError("params", "Expected attachment references");
      }
      const refs = p.refs.map((ref) => {
        if (!ref || typeof ref !== "object") {
          throw new HarnessError("params", "Expected attachment reference");
        }
        return {
          messageID: text(ref, "messageID")!,
          partID: text(ref, "partID")!,
        };
      });
      if (
        new Set(refs.map((ref) => JSON.stringify(ref))).size !== refs.length
      ) {
        throw new HarnessError(
          "params",
          "Expected unique attachment references",
        );
      }
      return refs;
    },
    handler: async (ctx, refs) => {
      const targets = ctx.instanceTargets();
      const signal = ctx.execution?.signal;
      if (
        targets.length === 1 &&
        refs.every((ref) => !ref.partID.startsWith(prefix))
      ) {
        return {
          items: await capability(targets[0], "history").attachments(
            refs,
            signal,
          ),
        };
      }
      const batches = new Map<
        SessionTarget,
        {
          ref: HistoryAttachmentRef;
          native: HistoryAttachmentRef;
          index: number;
        }[]
      >();
      // Validate the entire batch before calling any adapter. Results are
      // restored to the original reference and order after partitioning.
      const items = new Array<import("@otk/protocol").HistoryAttachment>(
        refs.length,
      );
      for (const [index, ref] of refs.entries()) {
        const { target, native } = attachmentRoute(targets, ref);
        const batch = batches.get(target) ?? [];
        batch.push({ ref, native, index });
        batches.set(target, batch);
      }
      const reads = [...batches].map(([target, batch]) => ({
        owner: target.sessionAdmission?.instanceID,
        history: capability(target, "history"),
        batch,
      }));
      await Promise.all(reads.map(async ({ history, batch, owner }) => {
        const result = await withHarnessFailure(
          owner,
          () =>
            history.attachments(
              batch.map(({ native }) => native),
              signal,
            ),
        );
        if (result.length !== batch.length) {
          throw new Error("Incomplete history attachment batch");
        }
        for (const [i, { ref, native, index }] of batch.entries()) {
          const item = result[i];
          if (
            item.ref.messageID !== native.messageID ||
            item.ref.partID !== native.partID
          ) {
            throw new Error("Mismatched history attachment reference");
          }
          items[index] = { ref, part: item.part };
        }
      }));
      return { items };
    },
  });
}
