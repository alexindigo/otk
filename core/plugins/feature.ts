// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import { parseJson } from "@otk/json";
import {
  type ContentOp,
  type ContentSession,
  entityKey,
  mergePromptSelection,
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
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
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
  sandboxNotice,
  sandboxProbe,
  type SandboxProbeResult,
} from "./sandbox-probe.ts";
import { PluginCatalogSource, PluginControlSource } from "./sources.ts";
import { SupervisionBridge } from "./supervision-bridge.ts";
import { PluginWorkerActions } from "./worker-actions.ts";

export interface PluginFeatureOptions {
  statePath: string;
  rpc: RpcRegistry;
  index: IndexStore;
  inbox: Pick<InboxFeature, "observeEntities"> & {
    states: Pick<InboxFeature["states"], "get">;
  };
  ledger: PromptLedger;
  catalog?: PluginCatalog;
  host?: Pick<PluginHostOptions, "workerFactory" | "clock" | "probe">;
  now?(): number;
  diagnostic?(error: unknown): void;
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

/** Application owner: durable host state, memory projections and Worker lifetime. */
export class PluginFeature implements FrameSource {
  readonly policy: PluginPolicyStore;
  readonly storage: PluginStore;
  readonly catalog: PluginCatalog;
  readonly host: PluginHost;
  readonly bridge: SupervisionBridge;
  readonly catalogSource: PluginCatalogSource;
  readonly controlSource: PluginControlSource;
  readonly actions: PluginWorkerActions;
  readonly #sessions = new Map<string, ContentSession>();
  readonly #meta = new Map<string, { lastPingAt?: number }>();
  readonly #stops: (() => void)[] = [];
  #entries: PluginEntry[] = [];
  #revision = 0;
  #allowed = false;
  #notice: string | undefined;
  #closed = false;
  #work: Promise<void> = Promise.resolve();
  #probe?: Promise<SandboxProbeResult>;
  constructor(readonly options: PluginFeatureOptions) {
    const { rpc, index, inbox, ledger } = options;
    this.policy = new PluginPolicyStore(rpc.context.directStore());
    this.storage = new PluginStore(this.policy.db);
    this.catalog = options.catalog ?? new PluginCatalog(options.statePath);
    this.catalogSource = new PluginCatalogSource(() => this.snapshotCatalog());
    this.controlSource = new PluginControlSource((id) => this.controls(id));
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
      probe: () => this.#probeSandbox(),
      rpc: (method, args, authority) =>
        this.actions.call(method, args, authority),
      changed: () => this.#publish(),
      diagnostic: (message) => options.diagnostic?.(message),
      reconcile: (authority) => this.bridge.reconcile(authority),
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
  }
  async start(): Promise<void> {
    await this.#discoverCatalog();
    if (this.#closed) return;
    this.#publish();
    const result = await this.#probeSandbox();
    this.#allowed = result.allowed;
    this.#notice = result.allowed ? undefined : sandboxNotice;
    await this.#refresh();
  }
  #probeSandbox(): Promise<SandboxProbeResult> {
    return this.#probe ??= (this.options.host?.probe ?? sandboxProbe)(
      this.options.statePath,
    );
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
        enabled(entry) &&
        !this.host.statuses().some((row) =>
          row.source === entry.source && row.pluginId === entry.id
        )
      ) await this.host.start(entry);
    }
    this.bridge.refreshControls();
    this.#publish();
  }
  snapshotCatalog(): PluginCatalogSnapshot {
    return {
      revision: this.#revision,
      userPluginsAllowed: this.#allowed,
      userPluginsNotice: this.#notice,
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
          enabled: entry.enabled,
          revision: this.policy.policy(entry.source, entry.id)?.revision ?? 0,
          paused: entry.paused,
          overridesBuiltin: entry.overridesBuiltin,
          approvalExpired: entry.approvalExpired,
          capabilities: entry.manifest?.capabilities ??
            { network: false, sendPrompt: false },
          controls: entry.manifest?.ui.composerControls ?? [],
          status: entry.error || entry.approvalExpired
            ? "failed"
            : !entry.enabled || entry.paused
            ? "stopped"
            : status?.status ?? "starting",
          lastError: entry.error ??
            (entry.approvalExpired
              ? "Plugin approval expired. Enable again to approve its current files."
              : status?.lastError),
        };
      }),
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
          if (!this.#allowed) {
            throw new HarnessError(
              "params",
              this.#notice ?? "User plugins unavailable",
            );
          }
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
    const host = this.host.close();
    await this.bridge.close();
    await host;
    await this.#work;
    this.#sessions.clear();
    this.#meta.clear();
  }
}
