// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { ascendingID, type ContentSession, isRealPrompt } from "@otk/protocol";
import type { PluginPolicyStore, PluginStore, StoreWrite } from "@otk/store";
import type { PromptLedger } from "../features/prompt-ledger/ledger.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import type { PluginEntry } from "./catalog.ts";
import { type PluginAuthority, redactDiagnostic } from "./host.ts";
import {
  type DecisionResult,
  type PluginDataBatchOp,
  type PluginDataScope,
  type SessionRecord,
  type StopDecision,
  validateRpc,
  type WorkerOperation,
} from "./rpc.ts";
import type { SupervisionBridge } from "./supervision-bridge.ts";

export function pluginNamespace(
  authority: Pick<PluginAuthority, "source" | "pluginId">,
): string {
  return `otk-plugin:${authority.source}:${authority.pluginId}`;
}
class RefusedDecision extends Error {
  constructor(readonly result: DecisionResult) {
    super("Plugin decision refused");
  }
}
export interface WorkerActionsOptions {
  rpc: RpcRegistry;
  policy: PluginPolicyStore;
  storage: PluginStore;
  ledger: PromptLedger;
  bridge: SupervisionBridge;
  entry(authority: PluginAuthority): PluginEntry | undefined;
  session(sessionID: string, session: ContentSession): void;
  tooltip(
    authority: PluginAuthority,
    controlID: string,
    sessionID: string,
    meta: { lastPingAt?: number } | null,
  ): void;
  now(): number;
  diagnostic(error: unknown): void;
  dataChanged?(
    authority: PluginAuthority,
    scope: PluginDataScope,
    revision: number,
  ): void;
}

/** All Worker effects use the host slot identity and re-fence after native reads. */
export class PluginWorkerActions {
  readonly #selectionReads = new Map<string, Set<object>>();
  readonly #dataRevisions = new Map<string, number>();
  constructor(readonly options: WorkerActionsOptions) {}
  /** Invalidate only reads in flight, including before a session is cached. */
  selectionChanged(sessionID: string): void {
    this.#selectionReads.delete(sessionID);
  }
  record(authority: PluginAuthority, sessionID: string): SessionRecord | null {
    const raw = this.options.storage.scope(pluginNamespace(authority)).get(
      `session:${sessionID}:record`,
    );
    if (raw === undefined) return null;
    try {
      const record = parseJson<SessionRecord>(raw);
      if (
        !Number.isSafeInteger(record.revision) || record.revision < 0 ||
        !Object.hasOwn(record, "value")
      ) throw new TypeError("Invalid plugin record");
      return record;
    } catch (error) {
      this.options.diagnostic(error);
      return null;
    }
  }
  async call(
    operation: WorkerOperation,
    args: unknown[],
    authority: PluginAuthority,
  ): Promise<unknown> {
    const entry = this.options.entry(authority);
    if (
      !authority.current() || !entry?.manifest || !entry.enabled || entry.paused
    ) throw new Error("Plugin retired");
    validateRpc(operation, args, entry.manifest);
    switch (operation) {
      case "data.get":
      case "data.set":
      case "data.delete":
      case "data.list":
      case "data.batch":
        return this.#data(operation, args, authority);
      case "sessionData.get":
        return this.record(authority, args[0] as string);
      case "sessionData.set": {
        const [id, value, options] = args as [
          string,
          unknown,
          { expectedRevision?: number } | undefined,
        ];
        return this.options.policy.db.write((tx) => {
          if (this.options.bridge.removed(id)) {
            return { ok: false, code: "conflict" };
          }
          return this.options.storage.setSessionRecordInTx(
            pluginNamespace(authority),
            id,
            JSON.stringify(value),
            options?.expectedRevision,
            tx,
          );
        });
      }
      case "controls.setTooltipMeta": {
        const [control, id, meta] = args as [
          string,
          string,
          { lastPingAt?: number } | null,
        ];
        this.options.tooltip(authority, control, id, meta);
        return;
      }
      case "actions.commitStopDecision":
        return await this.commit(args[0] as StopDecision, authority);
      case "diagnostics.warn":
        this.options.diagnostic(
          `[${authority.source}:${authority.pluginId}] ${
            redactDiagnostic(String(args[0]))
          }`,
        );
        return;
    }
  }
  #data(
    operation: WorkerOperation,
    args: unknown[],
    authority: PluginAuthority,
  ): unknown {
    const [scope, key, value, options] = args as [
      PluginDataScope,
      string,
      unknown,
      { expectedRevision?: number } | undefined,
    ];
    const { policy, storage } = this.options,
      namespace = pluginNamespace(authority);
    return policy.db.write((tx) => {
      if (!authority.current()) throw new Error("Plugin request retired");
      switch (operation) {
        case "data.get":
          return storage.getDataInTx(namespace, scope, key, tx);
        case "data.list":
          return storage.listDataInTx(
            namespace,
            scope,
            key,
            value as number | undefined,
            tx,
          );
        case "data.set": {
          const result = storage.setDataInTx(
            namespace,
            scope,
            key,
            JSON.stringify(value),
            options?.expectedRevision,
            tx,
          );
          if (result.ok) this.#dataChanged(authority, scope, tx);
          return result;
        }
        case "data.delete": {
          const result = storage.deleteDataInTx(
            namespace,
            scope,
            key,
            (value as { expectedRevision?: number } | undefined)
              ?.expectedRevision,
            tx,
          );
          if (result.ok && result.deleted) {
            this.#dataChanged(authority, scope, tx);
          }
          return result;
        }
        case "data.batch": {
          const result = storage.batchDataInTx(
            namespace,
            scope,
            args[1] as PluginDataBatchOp[],
            tx,
          );
          if (
            result.ok &&
            result.results.some((item) => item.op === "set" || item.deleted)
          ) this.#dataChanged(authority, scope, tx);
          return result;
        }
      }
    });
  }
  #dataChanged(
    authority: PluginAuthority,
    scope: PluginDataScope,
    tx: StoreWrite,
  ): void {
    const key = JSON.stringify([
      authority.source,
      authority.pluginId,
      scope.kind,
      scope.kind === "project"
        ? scope.projectKey
        : scope.kind === "task"
        ? scope.taskID
        : null,
    ]);
    this.options.policy.db.afterCommit(tx, () => {
      const revision = (this.#dataRevisions.get(key) ?? 0) + 1;
      this.#dataRevisions.set(key, revision);
      this.options.dataChanged?.(authority, scope, revision);
    });
  }
  async #readSession(
    sessionID: string,
    authority: PluginAuthority,
  ): Promise<ContentSession> {
    const { sessionReads } = this.options.rpc.context;
    let session = await sessionReads.getSession(
      sessionID,
      authority.signal,
      "send",
    );
    if (!session.selection?.agent || !session.selection.model) {
      const page = await sessionReads.listMessages(
        sessionID,
        {},
        authority.signal,
      );
      const fallbacks = [
        page.prompt,
        ...[...page.items].reverse().filter(isRealPrompt),
      ];
      for (const fallback of fallbacks) {
        if (!fallback) continue;
        const current = session.selection;
        session = {
          ...session,
          selection: {
            agent: current?.agent ?? fallback.agent,
            model: current?.model ?? fallback.model,
            variant: current?.model ? current.variant : fallback.variant,
          },
        };
        if (session.selection?.agent && session.selection.model) break;
      }
    }
    return session;
  }
  async commit(
    input: StopDecision,
    authority: PluginAuthority,
  ): Promise<DecisionResult> {
    const { policy, bridge, storage, ledger } = this.options;
    const entry = this.options.entry(authority);
    if (
      !authority.current() || !entry?.enabled || entry.paused || !entry.manifest
    ) {
      return {
        ok: false,
        code: "unauthorized",
        message: "Plugin is not active.",
      };
    }
    if (input.prompt && !entry.manifest.capabilities.sendPrompt) {
      return {
        ok: false,
        code: "unauthorized",
        message: "Plugin cannot send prompts.",
      };
    }
    const fence = bridge.occurrence(input.occurrenceToken, authority);
    if (!fence || fence.sessionID !== input.sessionID) {
      return {
        ok: false,
        code: "stale",
        message: "The settled occurrence expired.",
      };
    }
    let session: ContentSession | undefined;
    if (input.prompt) {
      const reads = this.#selectionReads.get(input.sessionID) ??
        new Set<object>();
      const read = {};
      reads.add(read);
      this.#selectionReads.set(input.sessionID, reads);
      try {
        session = await this.#readSession(input.sessionID, authority);
        if (this.#selectionReads.get(input.sessionID) !== reads) {
          return {
            ok: false,
            code: "stale",
            message: "The session selection changed.",
          };
        }
        this.options.session(input.sessionID, session);
      } finally {
        reads.delete(read);
        if (
          !reads.size && this.#selectionReads.get(input.sessionID) === reads
        ) {
          this.#selectionReads.delete(input.sessionID);
        }
      }
    }
    try {
      return policy.db.write((tx): DecisionResult => {
        if (
          !authority.current() ||
          !bridge.validateOccurrence(input.occurrenceToken, fence)
        ) {
          return {
            ok: false,
            code: "stale",
            message: "The settled occurrence expired.",
          };
        }
        const occurrenceKey = `${fence.controlId}:${fence.terminal}`;
        const existing = policy.effect(
          authority.source,
          authority.pluginId,
          input.sessionID,
          occurrenceKey,
        );
        if (existing && input.prompt) {
          if (existing.state === "withdrawn" || existing.state === "failed") {
            return {
              ok: false,
              code: "rejected",
              message:
                "The prompt for this occurrence already expired or failed.",
            };
          }
          const revision = this.record(authority, input.sessionID)?.revision ??
            0;
          if (revision === input.expectedRevision) {
            const state = storage.setSessionRecordInTx(
              pluginNamespace(authority),
              input.sessionID,
              JSON.stringify(input.statePatch),
              input.expectedRevision,
              tx,
            );
            if (!state.ok) {
              return {
                ok: false,
                code: "conflict",
                message: "Plugin state changed.",
              };
            }
            return {
              ok: true,
              revision: state.revision,
              messageID: existing.messageID,
            };
          }
          return {
            ok: true,
            revision,
            messageID: existing.messageID,
          };
        }
        const state = storage.setSessionRecordInTx(
          pluginNamespace(authority),
          input.sessionID,
          JSON.stringify(input.statePatch),
          input.expectedRevision,
          tx,
        );
        if (!state.ok) {
          return {
            ok: false,
            code: "conflict",
            message: "Plugin state changed.",
          };
        }
        if (!input.prompt) return state;
        const now = this.options.now();
        const messageID = ascendingID("msg");
        policy.recordEffect({
          source: authority.source,
          pluginId: authority.pluginId,
          controlId: fence.controlId,
          sessionID: input.sessionID,
          occurrenceKey,
          messageID,
          state: "admitted",
          proposedAt: now,
          createdAt: now,
          updatedAt: now,
        }, tx);
        const admitted = ledger.admitPluginPromptInTx({
          sessionID: input.sessionID,
          messageID,
          text: input.prompt.text,
          selection: session?.selection ?? {},
          origin: {
            kind: "plugin",
            source: authority.source,
            pluginId: authority.pluginId,
            label: entry.manifest!.name,
          },
          automation: {
            expires: "if-not-deliverable",
            source: authority.source,
            pluginId: authority.pluginId,
            controlId: fence.controlId,
            occurrenceKey,
            settledTerminal: fence.terminal,
            policyRevision: fence.policyRevision,
            controlRevision: fence.controlRevision,
          },
        }, tx);
        if (!admitted.ok) throw new RefusedDecision(admitted);
        return { ...state, messageID };
      });
    } catch (error) {
      if (error instanceof RefusedDecision) return error.result;
      throw error;
    }
  }
}
