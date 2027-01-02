// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { parseJson } from "@otk/json";
import { extname } from "@std/path";
import type { FileRendererPort } from "../files/local-file-http.ts";
import {
  type ContentOp,
  type ContentSession,
  type EffectiveFileRenderer,
  entityKey,
  type FileRendererDecl,
  mergePromptSelection,
  OperationFailure,
  type PluginCatalogSnapshot,
  type PluginControlReceipt,
  type PluginPolicyReceipt,
  type PluginsFrame,
  type PluginSource,
} from "@otk/protocol";
import { PluginPolicyStore, PluginStore } from "@otk/store";
import type { InboxFeature } from "../features/inbox.ts";
import type { PromptLedger } from "../features/prompt-ledger/ledger.ts";
import type { IndexStore } from "../index/store.ts";
import {
  localExecution,
  localWrite,
  mappedReceipt,
  metadataReceipt,
  nativeEffect,
  nativeExecution,
  readExecution,
} from "../requests/policies.ts";
import { ExecutionFailure } from "../requests/failures.ts";
import type { FrameSource } from "../ws/connections.ts";
import { sessionID, text } from "../ws/params.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import {
  approveUserPlugin,
  PluginCatalog,
  type PluginEntry,
} from "./catalog.ts";
import { PluginHost, type PluginHostOptions } from "./host.ts";
import { pluginIDPattern } from "./manifest.ts";
import {
  PluginCatalogSource,
  PluginControlSource,
  PluginDataSource,
} from "./sources.ts";
import { SupervisionBridge } from "./supervision-bridge.ts";
import { PluginWorkerActions } from "./worker-actions.ts";
import { activePlugin, PluginAssetsHttp } from "./assets.ts";
import { PluginToolBridge, type PluginToolLocation } from "./tool-bridge.ts";
import type { PluginToolContext } from "./rpc.ts";

export interface PluginFeatureOptions {
  statePath: string;
  rpc: RpcRegistry;
  index: IndexStore;
  inbox: Pick<InboxFeature, "observeEntities"> & {
    states: Pick<InboxFeature["states"], "get">;
  };
  ledger: PromptLedger;
  catalog?: PluginCatalog;
  host?: Pick<PluginHostOptions, "workerFactory" | "clock">;
  now?(): number;
  diagnostic?(error: unknown): void;
  task?(taskID: string): { name: string; directory: string } | undefined;
  tools?: { idleMs?: number; clock?: import("./host.ts").PluginClock };
}
export function pluginIdentity(
  raw: Record<string, unknown>,
): { source: PluginSource; pluginId: string } {
  if (raw.source !== "builtin" && raw.source !== "user") {
    throw new HarnessError("params", "Expected plugin source");
  }
  const pluginId = text(raw, "pluginId")!;
  if (!pluginIDPattern.test(pluginId)) {
    throw new HarnessError("params", "Invalid plugin ID");
  }
  return { source: raw.source, pluginId };
}
export function pluginPolicyReceipt(raw: unknown): PluginPolicyReceipt {
  const value = raw as PluginPolicyReceipt;
  const identity = pluginIdentity(value as unknown as Record<string, unknown>);
  if (
    typeof value.enabled !== "boolean" ||
    !Number.isSafeInteger(value.revision) || value.revision < 1
  ) throw new TypeError("Invalid plugin policy receipt");
  return { ...identity, enabled: value.enabled, revision: value.revision };
}
export function pluginControlReceipt(raw: unknown): PluginControlReceipt {
  const value = raw as PluginControlReceipt;
  const identity = pluginIdentity(value as unknown as Record<string, unknown>);
  if (
    !value.controlId || typeof value.on !== "boolean" ||
    !Number.isSafeInteger(value.revision) || value.revision < 1
  ) throw new TypeError("Invalid plugin control receipt");
  return {
    ...identity,
    controlId: value.controlId,
    sessionID: sessionID(value as unknown as Record<string, unknown>)!,
    on: value.on,
    revision: value.revision,
  };
}
function enabled(entry: PluginEntry): boolean {
  return entry.enabled && !entry.paused && !entry.error &&
    !entry.approvalExpired;
}
export function parsePanelCallReceipt(value: unknown): { completed: true } {
  if (
    !value || typeof value !== "object" ||
    (value as { completed?: unknown }).completed !== true
  ) {
    throw new TypeError("Invalid panel completion receipt");
  }
  return { completed: true };
}
export function panelCallFailure(cause: unknown): OperationFailure {
  const reason = (cause instanceof Error ? cause.message : String(cause))
    .replace(/[^\x20-\x7e]/g, " ")
    .replace(
      /(?:Bearer\s+|(?:token|secret|password|key)\s*[=:]\s*)\S+/gi,
      "[redacted]",
    )
    .replace(/(?:file:\/\/|\/)[^\s]+/g, "[path]").slice(0, 1000);
  return new OperationFailure(
    "rejected",
    "plugin.panel-call-failed",
    undefined,
    {
      actionLabel: "Plugin action",
      reason: reason || "Plugin action failed",
    },
  );
}
export const MAX_RENDER_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_RENDER_OUTPUT_BYTES = 8 * 1024 * 1024;
export interface FileRendererCandidate {
  entry: PluginEntry;
  declaration: FileRendererDecl;
  renderer: EffectiveFileRenderer;
}
/** The server owns precedence; clients consume only the effective map. */
export function resolveFileRenderers(
  entries: readonly PluginEntry[],
): Record<string, FileRendererCandidate[]> {
  const result: Record<string, FileRendererCandidate[]> = {};
  const ordered = entries.filter(enabled).toSorted((a, b) =>
    (a.source === b.source ? 0 : a.source === "user" ? -1 : 1) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  for (const entry of ordered) {
    for (const declaration of entry.manifest?.fileRenderers ?? []) {
      const renderer: EffectiveFileRenderer = {
        source: entry.source,
        pluginId: entry.id,
        rendererId: declaration.id,
        label: declaration.label,
        supportsLineHighlight: declaration.supportsLineHighlight,
        maxRenderBytes: MAX_RENDER_FILE_BYTES,
      };
      for (const extension of declaration.extensions) {
        (result[extension] ??= []).push({ entry, declaration, renderer });
      }
    }
  }
  return result;
}

/** Application owner: durable host state, memory projections and Worker lifetime. */
export class PluginFeature implements FrameSource {
  readonly policy: PluginPolicyStore;
  readonly storage: PluginStore;
  readonly catalog: PluginCatalog;
  readonly host: PluginHost;
  readonly bridge: SupervisionBridge;
  readonly catalogSource: PluginCatalogSource;
  readonly controlSource: PluginControlSource;
  readonly dataSource: PluginDataSource;
  readonly actions: PluginWorkerActions;
  readonly tools: PluginToolBridge;
  readonly #sessions = new Map<string, ContentSession>();
  readonly #meta = new Map<string, { lastPingAt?: number }>();
  readonly #stops: (() => void)[] = [];
  #entries: PluginEntry[] = [];
  #revision = 0;
  #closed = false;
  #work: Promise<void> = Promise.resolve();
  constructor(readonly options: PluginFeatureOptions) {
    const { rpc, index, inbox, ledger } = options;
    this.policy = new PluginPolicyStore(rpc.context.directStore());
    this.storage = new PluginStore(this.policy.db);
    this.catalog = options.catalog ?? new PluginCatalog(options.statePath);
    this.catalogSource = new PluginCatalogSource(() => this.snapshotCatalog());
    this.controlSource = new PluginControlSource((id) => this.controls(id));
    this.dataSource = new PluginDataSource();
    this.bridge = new SupervisionBridge({
      policy: this.policy,
      storage: this.storage,
      inbox,
      index,
      now: () => this.#now(),
      policyRevision: (source, id) => this.#policyRevision(source, id),
      diagnostic: (error) => options.diagnostic?.(error),
      dispatch: (authority, hook, payload, id) =>
        this.#entry(authority.source, authority.pluginId)?.manifest?.hooks
            .includes(hook)
          ? this.host.dispatch(
            authority.source,
            authority.pluginId,
            hook,
            payload,
            id,
          )
          : Promise.resolve(),
      pendingEffect: (source, id, session) => {
        const effect = this.policy.latestEffect(source, id, session);
        return effect && {
          terminal: Number(effect.occurrenceKey.split(":").at(-1)),
          occurrenceKey: effect.occurrenceKey,
          state: effect.state,
          proposedAt: effect.proposedAt,
          settledAt: effect.settledAt,
        };
      },
    });
    this.actions = new PluginWorkerActions({
      rpc,
      policy: this.policy,
      storage: this.storage,
      ledger,
      bridge: this.bridge,
      dataChanged: (authority, scope, revision) => {
        if (!this.#closed) {
          this.dataSource.publish({
            t: "plugins.data",
            source: authority.source,
            pluginId: authority.pluginId,
            scope,
            revision,
          });
        }
      },
      entry: (authority) => this.#entry(authority.source, authority.pluginId),
      session: (id, session) => this.#sessions.set(id, session),
      tooltip: (authority, control, id, meta) => {
        const slot = JSON.stringify([
          authority.source,
          authority.pluginId,
          control,
          id,
        ]);
        if (meta) this.#meta.set(slot, meta);
        else this.#meta.delete(slot);
        this.controlSource.publish();
      },
      now: () => this.#now(),
      diagnostic: (error) => options.diagnostic?.(error),
    });
    this.host = new PluginHost({
      ...options.host,
      catalog: this.catalog,
      rpc: (method, args, authority) =>
        this.actions.call(method, args, authority),
      changed: () => this.#publish(),
      diagnostic: (message) => options.diagnostic?.(message),
      reconcile: (authority) => this.bridge.reconcile(authority),
    });
    this.tools = new PluginToolBridge({
      ...options.tools,
      entries: () => this.#entries,
      prepare: (entry) => this.catalog.prepare(entry),
      host: this.host,
      location: (id) => {
        const entry = index.getMetadata(id);
        if (!entry || entry.deleted || entry.archived || !entry.directory) {
          return;
        }
        const instanceID = index.projectInstance(id);
        try {
          const target = rpc.context.sessionTarget(id);
          if (target.available === false) return;
          return {
            instanceID,
            directory: entry.directory,
            toolHost: target.harness.core.toolHost,
          };
        } catch {
          return;
        }
      },
      context: (location, id) => this.toolContext(location, id),
      diagnostic: (error) => options.diagnostic?.(error),
    });
    this.#stops.push(ledger.bindAutomation({
      policyRevision: (source, id) => this.#policyRevision(source, id),
      snapshot: (id) => {
        const entity = inbox.states.get(entityKey("session", id)),
          session = this.#sessions.get(id);
        return entity && session ? { entity, session } : undefined;
      },
      onAutomationSettled: (event) => {
        const effect = this.policy.effect(
          event.source,
          event.pluginId,
          event.sessionID,
          event.occurrenceKey,
        );
        if (effect) {
          this.bridge.promptResolved(event.source, event.pluginId, {
            ...event,
            terminal: Number(effect.occurrenceKey.split(":").at(-1)),
          });
        }
      },
    }));
    this.#stops.push(
      rpc.observeSessionActivity(({ method, sessionID, resourceID }) => {
        if (
          method === "session.prompt" || method === "session.outbox.enqueue"
        ) this.tools.activity(sessionID);
        if (method === "session.abort") {
          this.bridge.invalidate(sessionID, "abort");
        } else if (
          (method === "session.prompt" ||
            method === "session.outbox.enqueue") &&
          !(resourceID && ledger.isAutomationPrompt(sessionID, resourceID))
        ) this.bridge.invalidate(sessionID, "prompt");
      }),
    );
    this.#stops.push(
      inbox.observeEntities((_upserts, removals) => {
        for (const removal of removals) {
          if (!removal.permanent) continue;
          this.#forgetSession(removal.id);
          this.controlSource.publish();
        }
      }),
      index.observe((entry) =>
        this.policy.db.afterCurrentWrite(() => {
          this.tools.observe(
            entry.id,
            !entry.deleted && !entry.archived &&
              (entry.status === "busy" || entry.status === "retry"),
          );
          if (entry.deleted) this.#forgetSession(entry.id);
          this.controlSource.publish();
        })
      ),
    );
    this.#register(rpc);
  }
  #now(): number {
    return this.options.now?.() ?? Date.now();
  }
  #forgetSession(id: string): void {
    this.#sessions.delete(id);
    for (const key of this.#meta.keys()) {
      if (parseJson<string[]>(key)[3] === id) this.#meta.delete(key);
    }
  }
  #entry(source: PluginSource, id: string): PluginEntry | undefined {
    return this.#entries.find((entry) =>
      entry.source === source && entry.id === id
    );
  }
  #policyRevision(source: PluginSource, id: string): number | undefined {
    const entry = this.#entry(source, id),
      policy = this.policy.policy(source, id);
    if (
      !entry || !enabled(entry) || !(policy?.enabled ?? source === "builtin")
    ) return;
    if (
      !this.host.statuses().some((status) =>
        status.source === source && status.pluginId === id &&
        status.status === "ready"
      )
    ) return;
    return policy?.revision ?? 0;
  }
  #publish(): void {
    if (this.#closed) return;
    this.#revision++;
    this.catalogSource.publish();
    this.controlSource.publish();
    void this.tools?.refresh();
  }
  async start(): Promise<void> {
    await this.#discoverCatalog();
    if (this.#closed) return;
    this.#publish();
    await this.#refresh();
  }
  async #discoverCatalog(): Promise<void> {
    this.#entries = await this.catalog.discover((source, id) =>
      this.policy.policy(source, id)
    );
  }
  async #refresh(): Promise<void> {
    if (this.#closed) return;
    await this.#discoverCatalog();
    if (this.#closed) return;
    for (const status of this.host.statuses()) {
      const entry = this.#entry(status.source, status.pluginId);
      if (!entry || !enabled(entry)) {
        await this.host.stop(status.source, status.pluginId);
      }
    }
    for (const entry of this.#entries) {
      if (this.#closed) return;
      if (
        enabled(entry) && !!entry.manifest?.runtime?.server &&
        !this.host.statuses().some((row) =>
          row.source === entry.source && row.pluginId === entry.id
        )
      ) await this.host.start(entry);
    }
    this.bridge.refreshControls();
    for (const entry of this.options.index.snapshotEntries()) {
      if (entry.status === "busy" || entry.status === "retry") {
        this.tools.observe(entry.id, true);
      }
    }
    await this.tools.refresh();
    this.#publish();
  }
  snapshotCatalog(): PluginCatalogSnapshot {
    return {
      revision: this.#revision,
      userPluginsAllowed: true,
      fileRenderers: Object.fromEntries(
        Object.entries(this.#fileRenderers()).map((
          [extension, candidates],
        ) => [extension, candidates[0].renderer]),
      ),
      plugins: this.#entries.map((entry) => {
        const status = this.host.statuses().find((row) =>
          row.source === entry.source && row.pluginId === entry.id
        );
        return {
          source: entry.source,
          pluginId: entry.id,
          name: entry.manifest?.name ?? entry.id,
          version: entry.manifest?.version,
          description: entry.manifest?.description,
          digest: entry.digest,
          clientEntry: entry.manifest?.runtime?.client,
          panels: entry.panels,
          enabled: entry.enabled,
          revision: this.policy.policy(entry.source, entry.id)?.revision ?? 0,
          paused: entry.paused,
          overridesBuiltin: entry.overridesBuiltin,
          approvalExpired: entry.approvalExpired,
          capabilities: entry.manifest?.capabilities ??
            { network: false, sendPrompt: false },
          controls: entry.manifest?.ui.composerControls ?? [],
          fileRenderers: entry.manifest?.fileRenderers,
          tools: entry.manifest?.tools,
          skills: entry.skills,
          status: entry.error || entry.approvalExpired
            ? "failed"
            : !entry.enabled || entry.paused
            ? "stopped"
            : !entry.manifest?.runtime?.server
            ? "ready"
            : status?.status ?? "starting",
          lastError: entry.error ??
            (entry.approvalExpired
              ? "Plugin approval expired. Enable again to approve its current files."
              : status?.lastError),
        };
      }),
    };
  }
  #fileRenderers(): Record<string, FileRendererCandidate[]> {
    return resolveFileRenderers(
      this.#closed
        ? []
        : this.#entries.filter((entry) =>
          this.policy.policy(entry.source, entry.id)?.enabled ?? entry.enabled
        ),
    );
  }
  assetHandler(): PluginAssetsHttp {
    return new PluginAssetsHttp({
      entries: () => this.#closed ? [] : this.#entries,
      prepare: (entry) => this.catalog.prepare(entry),
    });
  }
  fileRendererPort(): FileRendererPort {
    const candidates = (name: string) =>
      this.#fileRenderers()[extname(name).toLowerCase()] ?? [];
    return {
      match: (name) => candidates(name)[0]?.renderer,
      render: async (input, signal) => {
        if (
          new TextEncoder().encode(input.text).length > MAX_RENDER_FILE_BYTES
        ) {
          return { kind: "too-large", maxBytes: MAX_RENDER_FILE_BYTES };
        }
        for (const candidate of candidates(input.name)) {
          const current = () =>
            candidates(input.name).some((item) =>
              item.entry.source === candidate.entry.source &&
              item.entry.id === candidate.entry.id &&
              item.entry.digest === candidate.entry.digest &&
              item.declaration.id === candidate.declaration.id
            );
          if (!current()) continue;
          try {
            const value = await this.host.request(
              candidate.entry.source,
              candidate.entry.id,
              "render",
              candidate.declaration.id,
              {
                rendererId: candidate.declaration.id,
                name: input.name,
                text: input.text,
              },
              {
                signal,
                timeoutMs: 5_000,
                restartOnTimeout: true,
                failureKey: input.sha256,
              },
            );
            signal.throwIfAborted();
            if (!current()) return { kind: "abstain" };
            if (value === null) continue;
            if (!value || typeof value !== "object" || Array.isArray(value)) {
              return {
                kind: "error",
                reason: "Renderer returned invalid output",
              };
            }
            const output = value as { html?: unknown; title?: unknown };
            if (
              typeof output.html !== "string" ||
              (output.title !== undefined &&
                typeof output.title !== "string") ||
              new TextEncoder().encode(output.html).length >
                MAX_RENDER_OUTPUT_BYTES
            ) {
              return {
                kind: "error",
                reason: "Renderer returned invalid output",
              };
            }
            return {
              kind: "rendered",
              renderer: candidate.renderer,
              html: output.html,
              title: output.title as string | undefined,
            };
          } catch {
            signal.throwIfAborted();
            return current()
              ? { kind: "error", reason: "File renderer unavailable" }
              : { kind: "abstain" };
          }
        }
        return { kind: "abstain" };
      },
    };
  }
  controls(
    id: string | null,
  ): Extract<PluginsFrame, { t: "plugins.controls" }> {
    const metadata = id ? this.options.index.getMetadata(id) : undefined;
    const saved = id ? this.policy.controls(id) : [];
    const supportsSettlement = this.#supportsSettlement(id);
    const catalog = this.snapshotCatalog();
    return {
      t: "plugins.controls",
      sessionID: id,
      catalogRevision: catalog.revision,
      controls: !metadata || metadata.deleted || metadata.archived
        ? []
        : catalog.plugins.flatMap((plugin) =>
          !plugin.enabled || plugin.paused
            ? []
            : plugin.controls.map((control) => {
              const row = saved.find((row) =>
                row.source === plugin.source &&
                row.pluginId === plugin.pluginId && row.controlId === control.id
              );
              const meta = this.#meta.get(
                JSON.stringify([
                  plugin.source,
                  plugin.pluginId,
                  control.id,
                  id,
                ]),
              );
              return {
                source: plugin.source,
                pluginId: plugin.pluginId,
                controlId: control.id,
                revision: row?.revision ?? 0,
                on: row?.enabled ?? false,
                status: plugin.status,
                visible: (!control.rootOnly || !metadata.parentID) &&
                  (!control.requiresSettlement || supportsSettlement),
                ...meta,
              };
            })
        ),
    };
  }
  #supportsSettlement(id: string | null): boolean {
    if (!id) return false;
    try {
      return this.options.rpc.context.sessionTarget(id).harness.core
        .supportsSettlement === true;
    } catch {
      return false;
    }
  }
  #register(rpc: RpcRegistry): void {
    rpc.capabilities.add("plugins");
    const resource = () => ({ resource: "plugin-policy" });
    rpc.register("plugins.list", {
      execution: readExecution(resource),
      params: () => ({}),
      handler: () => this.snapshotCatalog(),
    });
    const panelCallReceipt = mappedReceipt(
      "plugin-panel-call",
      parsePanelCallReceipt,
      (_result: { value: unknown }) => ({ completed: true as const }),
      () => ({ value: undefined as unknown, resultUnavailable: true as const }),
    );
    rpc.register("plugins.panel.call", {
      execution: {
        ...nativeExecution(
          (params: { source: PluginSource; pluginId: string }) => ({
            resource: "plugin-panel",
            id: `${params.source}:${params.pluginId}`,
          }),
          panelCallReceipt,
        ),
        recover(_ctx, record) {
          if (record.receipt_kind === "plugin-panel-call") {
            return Promise.resolve({
              state: "complete",
              result: panelCallReceipt.restore(record),
            });
          }
          return Promise.reject(
            new ExecutionFailure({
              code: "plugin.panel-call-unknown",
              retry: "none",
              facts: {
                outcome: "unknown",
                reason:
                  "The plugin action could not be confirmed after reconnect.",
              },
            }),
          );
        },
      },
      params(raw) {
        const method = text(raw, "method")!;
        if (method.length > 200) {
          throw new HarnessError("params", "Invalid panel method");
        }
        return { ...pluginIdentity(raw), method, params: raw.params };
      },
      handler: (ctx, input) => {
        const entry = this.#entry(input.source, input.pluginId);
        if (
          this.#closed || !entry || !activePlugin(entry) ||
          !entry.manifest?.runtime?.server
        ) {
          throw panelCallFailure(new Error("Plugin server is unavailable"));
        }
        return nativeEffect(
          ctx,
          async (operation) => {
            try {
              return {
                value: await this.host.request(
                  input.source,
                  input.pluginId,
                  "panel",
                  input.method,
                  input.params,
                  { signal: operation?.signal, timeoutMs: 30_000 },
                ),
              };
            } catch (cause) {
              if (operation?.signal.aborted) throw cause;
              throw panelCallFailure(cause);
            }
          },
          panelCallReceipt,
          "external",
        );
      },
    });
    const policyReceipt = metadataReceipt("plugin-policy", pluginPolicyReceipt);
    rpc.register("plugins.setEnabled", {
      execution: {
        ...localExecution(resource, policyReceipt),
        ordering: "target",
      },
      params(raw) {
        if (typeof raw.enabled !== "boolean") {
          throw new HarnessError("params", "Expected enabled boolean");
        }
        return { ...pluginIdentity(raw), enabled: raw.enabled };
      },
      handler: async (ctx, input) => {
        const wait = <T>(work: Promise<T>) =>
          ctx.execution?.wait?.(work) ?? work;
        const entry = this.#entry(input.source, input.pluginId);
        if (!entry || input.enabled && entry.error) {
          throw new HarnessError("params", "Plugin is unavailable");
        }
        let digest = entry.approvedDigest;
        if (input.source === "user" && input.enabled) {
          digest = (await wait(
            approveUserPlugin(entry.directory, this.options.statePath),
          )).digest;
        }
        ctx.execution?.signal.throwIfAborted();
        const result = localWrite(ctx, (tx) => {
          const row = this.policy.setPolicy({
            ...input,
            approvedDigest: digest,
            updatedAt: this.#now(),
          }, tx);
          // Revoke old tokens immediately after the receipt and policy commit.
          this.policy.db.afterCommit(tx, () => {
            // Fence publication and in-flight render results before async teardown.
            entry.enabled = input.enabled;
            this.#publish();
            for (const control of this.policy.enabledSessions()) {
              if (control.pluginId === input.pluginId) {
                this.bridge.invalidate(control.sessionID, "control");
                this.options.ledger.withdrawAutomation(control.sessionID, {
                  source: control.source,
                  pluginId: input.pluginId,
                });
              }
            }
            this.#work = this.#work.then(async () => {
              await this.host.stop(input.source, input.pluginId);
              await this.#refresh();
            }).catch((error) => this.options.diagnostic?.(error));
          });
          return {
            source: row.source,
            pluginId: row.pluginId,
            enabled: row.enabled,
            revision: row.revision,
          };
        }, policyReceipt);
        await wait(this.#work);
        return result;
      },
    });
    const controlReceipt = metadataReceipt(
      "plugin-control",
      pluginControlReceipt,
    );
    rpc.register("plugins.control.set", {
      execution: {
        ...localExecution(
          (input: { sessionID: string }) => ({ sessionID: input.sessionID }),
          controlReceipt,
        ),
        ordering: "target",
      },
      params(raw) {
        if (
          typeof raw.on !== "boolean" || raw.expectedRevision !== undefined &&
            (!Number.isSafeInteger(raw.expectedRevision) ||
              Number(raw.expectedRevision) < 0)
        ) throw new HarnessError("params", "Invalid plugin control state");
        return {
          ...pluginIdentity(raw),
          controlId: text(raw, "controlId")!,
          sessionID: sessionID(raw)!,
          on: raw.on,
          expectedRevision: raw.expectedRevision as number | undefined,
        };
      },
      handler: (ctx, input) =>
        localWrite(ctx, (tx) => {
          const entry = this.#entry(input.source, input.pluginId);
          const control = entry?.manifest?.ui.composerControls.find((row) =>
            row.id === input.controlId
          );
          const metadata = this.options.index.getMetadata(input.sessionID);
          if (
            !entry || !enabled(entry) || !control || !metadata ||
            metadata.deleted || metadata.archived ||
            control.rootOnly && metadata.parentID ||
            control.requiresSettlement &&
              !this.#supportsSettlement(input.sessionID)
          ) {
            throw new HarnessError(
              "params",
              "Control is unavailable for this session",
            );
          }
          const terminal = Math.max(
            this.options.inbox.states.get(entityKey("session", input.sessionID))
              ?.terminal ?? 0,
            metadata.activity?.terminal ?? 0,
          );
          const row = this.policy.setControl(
            {
              source: input.source,
              pluginId: input.pluginId,
              controlId: input.controlId,
              sessionID: input.sessionID,
              enabled: input.on,
              baselineTerminal: terminal,
              updatedAt: this.#now(),
            },
            input.expectedRevision,
            tx,
          );
          if (!row) {
            throw new HarnessError(
              "conflict",
              "Plugin control changed; try again",
            );
          }
          if (!input.on) {
            this.options.ledger.withdrawAutomation(input.sessionID, {
              source: input.source,
              pluginId: input.pluginId,
              controlId: input.controlId,
            }, tx);
          }
          this.policy.db.afterCommit(tx, () => {
            this.bridge.controlChanged(row);
            this.controlSource.publish();
          });
          return {
            source: row.source,
            pluginId: row.pluginId,
            controlId: row.controlId,
            sessionID: row.sessionID,
            on: row.enabled,
            revision: row.revision,
          };
        }, controlReceipt),
    });
  }
  retained(): readonly string[] {
    return this.bridge.retained();
  }
  toolContext(
    location: PluginToolLocation,
    sessionID?: string,
  ): PluginToolContext {
    const entry = sessionID ? this.options.index.get(sessionID) : undefined;
    const taskID = entry?.hierarchy?.taskID ??
      (sessionID
        ? this.options.index.hierarchy.node(sessionID)?.taskID
        : undefined);
    const task = taskID ? this.options.task?.(taskID) : undefined;
    return {
      ...(sessionID ? { sessionID } : {}),
      ...(taskID ? { taskID } : {}),
      ...(task?.name ? { taskName: task.name } : {}),
      directory: location.directory,
      projectKey: task?.directory ??
        this.options.index.hierarchy.project(
          location.directory,
          entry?.projectID,
          sessionID,
        ),
      instanceID: location.instanceID,
    };
  }
  subscriptions(id: string, count: number): void {
    this.tools.subscriptions(id, count);
  }
  instanceConnection(
    instanceID: string,
    state: import("@otk/protocol").HarnessState,
  ): void {
    if (state === "connected" || state === "unavailable") {
      this.tools.connection(instanceID);
    }
  }
  listen(): () => void {
    return () => {};
  }
  content(id: string, event: ContentOp): void {
    if (event.op === "session.selection") {
      this.actions.selectionChanged(id);
      const session = this.#sessions.get(id);
      if (session) {
        session.selection = mergePromptSelection(
          session.selection ?? {},
          event.selection,
        );
      }
    }
    if (event.op === "session.revert") {
      this.#sessions.delete(id);
      this.bridge.invalidate(id, "prompt");
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    for (const stop of this.#stops) stop();
    await this.tools.close();
    const host = this.host.close();
    await this.bridge.close();
    await host;
    await this.#work;
    this.#sessions.clear();
    this.#meta.clear();
  }
}
