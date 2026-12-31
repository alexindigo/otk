// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { ascendingID, type ContentSession } from "@otk/protocol";
import type { PluginPolicyStore, PluginStore } from "@otk/store";
import type { PromptLedger } from "../features/prompt-ledger/ledger.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import type { PluginEntry } from "./catalog.ts";
import type { PluginAuthority } from "./host.ts";
import {
  type DecisionResult,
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
}

/** All Worker effects use the host slot identity and re-fence after native reads. */
export class PluginWorkerActions {
  constructor(readonly options: WorkerActionsOptions) {}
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
      case "sessionData.get":
        return this.record(authority, args[0] as string);
      case "sessionData.set": {
        const [id, value, options] = args as [
          string,
          unknown,
          { expectedRevision?: number } | undefined,
        ];
        return this.options.policy.db.write((tx) =>
          this.options.storage.setSessionRecordInTx(
            pluginNamespace(authority),
            id,
            JSON.stringify(value),
            options?.expectedRevision,
            tx,
          )
        );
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
        return;
    }
  }
  async commit(
    input: StopDecision,
    authority: PluginAuthority,
  ): Promise<DecisionResult> {
    const { policy, bridge, storage, ledger, rpc } = this.options;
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
      session = await rpc.context.sessionReads.getSession(
        input.sessionID,
        authority.signal,
        "send",
      );
      if (!session.selection?.agent || !session.selection.model) {
        const page = await rpc.context.sessionReads.listMessages(
          input.sessionID,
          {},
          authority.signal,
        );
        const latest = [...page.items].reverse().find((message) =>
          message.role === "user"
        );
        if (latest?.role === "user") {
          const current = session.selection;
          session = {
            ...session,
            selection: {
              agent: current?.agent ?? latest.agent,
              model: current?.model ?? latest.model,
              variant: current?.model ? current.variant : latest.variant,
            },
          };
        }
      }
      this.options.session(input.sessionID, session);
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
          return {
            ok: true,
            revision: this.record(authority, input.sessionID)?.revision ?? 0,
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
