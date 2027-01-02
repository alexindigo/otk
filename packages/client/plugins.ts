// SPDX-License-Identifier: LGPL-3.0-only
import {
  type EffectiveFileRenderer,
  isSessionID,
  type PluginCatalogSnapshot,
  type PluginControlDecl,
  type PluginControlReceipt,
  type PluginControlState,
  type PluginPanelSummary,
  type PluginPolicyReceipt,
  type PluginsFrame,
  type PluginSource,
  type PluginSummary,
  type ServerFrame,
} from "@otk/protocol";
import type { SidecarConnection } from "./connection.ts";
import { durableChoices } from "./publish-intent.ts";
import { createState, type StateFactory } from "./state.ts";
import { RequestFailure } from "./failures.ts";

export type PluginCatalogState =
  | { tag: "unsupported" | "loading" }
  | { tag: "failed"; error: unknown }
  | { tag: "ready"; value: PluginCatalogSnapshot };
export interface PluginControlView extends PluginControlState {
  declaration: PluginControlDecl;
  requested?: boolean;
}
export type PluginSettingView = PluginSummary & { requested?: boolean };
export interface PluginPanelView extends PluginPanelSummary {
  source: PluginSource;
  pluginId: string;
  digest: string;
  clientEntry: string;
  panelKey: string;
}
/** Resolve against the owning sidecar, retaining any reverse-proxy path prefix. */
export function pluginAssetUrl(
  api: URL,
  source: PluginSource,
  pluginId: string,
  digest: string,
  path: string,
): string {
  if (
    !/^[a-z0-9][a-z0-9-]{0,63}$/.test(pluginId) ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !path || /[\\\0:%?#]/.test(path) ||
    path.split("/").some((part) => !part || part === "." || part === "..")
  ) throw new TypeError("Invalid plugin asset");
  return new URL(
    `plugins/${source}/${pluginId}/${digest}/${
      path.split("/").map(encodeURIComponent).join("/")
    }`,
    api,
  ).href;
}
export function pluginPanels(
  catalog: PluginCatalogSnapshot,
): PluginPanelView[] {
  return catalog.plugins.flatMap((plugin) =>
    !plugin.enabled || plugin.paused || plugin.approvalExpired ||
      !plugin.digest || !plugin.clientEntry
      ? []
      : (plugin.panels ?? []).map((panel) => ({
        ...panel,
        source: plugin.source,
        pluginId: plugin.pluginId,
        digest: plugin.digest!,
        clientEntry: plugin.clientEntry!,
        panelKey: `plugin:${plugin.pluginId}:${panel.id}`,
      }))
  );
}
export type PluginDataChange = Extract<PluginsFrame, { t: "plugins.data" }> | {
  t: "reconnect";
};
type Choice =
  | {
    method: "plugins.setEnabled";
    params: Omit<PluginPolicyReceipt, "revision">;
  }
  | {
    method: "plugins.control.set";
    params: Omit<PluginControlReceipt, "revision">;
  };
export interface Plugins {
  readonly catalog: PluginCatalogState;
  settings(): readonly PluginSettingView[];
  panels(): readonly PluginPanelView[];
  callPanel(
    source: PluginSource,
    pluginId: string,
    method: string,
    params?: unknown,
    signal?: AbortSignal,
  ): Promise<unknown>;
  fileRendererFor(nameOrPath: string): EffectiveFileRenderer | undefined;
  controls(sessionID: string): readonly PluginControlView[];
  chooseControl(input: Omit<PluginControlReceipt, "revision">): void;
  setEnabled(source: PluginSource, pluginId: string, enabled: boolean): void;
  onDataChanged(listener: (change: PluginDataChange) => void): () => void;
  receive(frame: ServerFrame): void;
  refresh(): Promise<void>;
  stop(): void;
}
export function pluginChoiceKey(choice: Choice): string {
  return JSON.stringify([
    choice.method,
    choice.method === "plugins.control.set" ? choice.params.sessionID : null,
    choice.params.source,
    choice.params.pluginId,
    choice.method === "plugins.control.set" ? choice.params.controlId : null,
  ]);
}
export function joinPluginControls(
  catalog: PluginCatalogSnapshot,
  frame: Extract<PluginsFrame, { t: "plugins.controls" }> | undefined,
  sessionID: string,
): PluginControlView[] {
  if (
    !isSessionID(sessionID) || frame?.sessionID !== sessionID ||
    frame.catalogRevision !== catalog.revision
  ) return [];
  return frame.controls.flatMap((control) => {
    const plugin = catalog.plugins.find((item) =>
      item.source === control.source && item.pluginId === control.pluginId
    );
    const declaration = plugin?.controls.find((item) =>
      item.id === control.controlId
    );
    return plugin?.enabled && !plugin.paused && declaration && control.visible
      ? [{ ...control, declaration }]
      : [];
  });
}

/** Retain last-known plugin controls across same-principal reconnects. */
export function shouldClearPluginControlsOnWelcome(input: {
  supported: boolean;
  previousPrincipal?: string;
  nextPrincipal?: string;
}): boolean {
  return !input.supported ||
    (input.previousPrincipal !== undefined &&
      input.previousPrincipal !== input.nextPrincipal);
}

/** One sidecar/account owner. Controls borrow catalog declarations at its revision. */
export function createPlugins(o: {
  connection: SidecarConnection;
  factory?: StateFactory;
  storage?: Storage | null;
  failed?(error: unknown): void;
}): Plugins {
  const { connection } = o;
  const state = (o.factory ?? createState)({
    catalog: { tag: "loading" } as PluginCatalogState,
    controls: undefined as
      | Extract<PluginsFrame, { t: "plugins.controls" }>
      | undefined,
    controlCatalog: undefined as PluginCatalogSnapshot | undefined,
    pendingControls: undefined as
      | Extract<PluginsFrame, { t: "plugins.controls" }>
      | undefined,
    revision: 0,
  });
  let epoch = 0, catalogEpoch = 0, controlsEpoch = 0;
  let supported = false, stopped = false;
  let attachedPrincipal: string | undefined;
  let refreshing: { epoch: number; work: Promise<void> } | undefined;
  const dataListeners = new Set<(change: PluginDataChange) => void>();
  function dataChanged(change: PluginDataChange): void {
    for (const listener of dataListeners) listener(change);
  }
  const publish = () => state.update((draft) => draft.revision++);
  const choices = durableChoices<Choice>({
    storage: o.storage,
    storageKey: (principal) =>
      JSON.stringify([
        "otk.plugins.v1",
        connection.base.href,
        connection.requests.clientID,
        principal,
      ]),
    intent: () => connection.rpc.intent(),
    ready: () =>
      !stopped && supported && connection.connected &&
      state.state.catalog.tag === "ready",
    publish,
    restore(key, choice) {
      if (
        !choice ||
        !["plugins.setEnabled", "plugins.control.set"].includes(
          choice.method,
        ) ||
        !["builtin", "user"].includes(choice.params.source) ||
        typeof choice.params.pluginId !== "string" ||
        choice.method === "plugins.control.set" &&
          (!isSessionID(choice.params.sessionID) ||
            typeof choice.params.on !== "boolean" ||
            typeof choice.params.controlId !== "string") ||
        choice.method === "plugins.setEnabled" &&
          typeof choice.params.enabled !== "boolean" ||
        pluginChoiceKey(choice) !== key
      ) throw new TypeError("Invalid retained plugin choice");
      return choice;
    },
    async run(_key, choice, options) {
      const current = epoch;
      if (choice.method === "plugins.control.set") {
        const receipt = await connection.rpc.call(
          choice.method,
          choice.params,
          options,
        );
        if (current !== epoch || stopped) return;
        settleChoices(receipt);
      } else {
        const receipt = await connection.rpc.call(
          choice.method,
          choice.params,
          options,
        );
        if (current !== epoch || stopped) return;
        state.update((draft) => {
          if (draft.catalog.tag !== "ready") return;
          const item = draft.catalog.value.plugins.find((item) =>
            item.source === receipt.source && item.pluginId === receipt.pluginId
          );
          if (item && item.revision <= receipt.revision) {
            Object.assign(item, receipt);
          }
        });
        await refresh();
      }
    },
    failed: (_key, cause) => o.failed?.(cause),
  });
  function settleChoices(receipt: PluginControlReceipt): void {
    state.update((draft) => {
      for (const frame of [draft.controls, draft.pendingControls]) {
        if (frame?.sessionID !== receipt.sessionID) continue;
        const item = frame.controls.find((item) =>
          item.source === receipt.source &&
          item.pluginId === receipt.pluginId &&
          item.controlId === receipt.controlId
        );
        if (item && item.revision <= receipt.revision) {
          item.on = receipt.on;
          item.revision = receipt.revision;
        }
      }
    });
  }
  function catalog(snapshot: PluginCatalogSnapshot): void {
    const before = state.state.catalog;
    if (
      catalogEpoch === epoch && before.tag === "ready" &&
      before.value.revision > snapshot.revision
    ) {
      return;
    }
    catalogEpoch = epoch;
    state.update((draft) => {
      draft.catalog = { tag: "ready", value: snapshot };
      if (draft.pendingControls?.catalogRevision === snapshot.revision) {
        draft.controls = draft.pendingControls;
        draft.controlCatalog = snapshot;
        draft.pendingControls = undefined;
        controlsEpoch = epoch;
      } else if (
        controlsEpoch === epoch &&
        draft.controls?.catalogRevision === snapshot.revision
      ) {
        draft.controlCatalog = snapshot;
      }
    });
    choices.pump();
  }
  function refresh(): Promise<void> {
    if (!supported || stopped) return Promise.resolve();
    if (refreshing?.epoch === epoch) return refreshing.work;
    const current = epoch;
    if (state.state.catalog.tag !== "ready") {
      state.update((draft) => {
        draft.catalog = { tag: "loading" };
      });
    }
    const work = loadCatalog(current).finally(() => {
      if (refreshing?.work === work) refreshing = undefined;
    });
    refreshing = { epoch: current, work };
    return work;
  }
  async function loadCatalog(current: number): Promise<void> {
    try {
      const snapshot = await connection.rpc.call("plugins.list", {}, {
        presentation: "feature-owned",
      });
      if (current === epoch && !stopped) catalog(snapshot);
    } catch (error) {
      if (
        current === epoch && !stopped && state.state.catalog.tag !== "ready"
      ) {
        state.update((draft) => {
          draft.catalog = { tag: "failed", error };
        });
      }
    }
  }
  return {
    get catalog() {
      return state.state.catalog;
    },
    panels() {
      const current = state.state.catalog;
      return current.tag === "ready" ? pluginPanels(current.value) : [];
    },
    async callPanel(source, pluginId, method, params, signal) {
      try {
        const result = await connection.rpc.call("plugins.panel.call", {
          source,
          pluginId,
          method,
          params,
        }, {
          presentation: "feature-owned",
          signal,
        });
        if (result.resultUnavailable) {
          throw new Error(
            "The plugin action completed before reconnect, but its return value is no longer available.",
          );
        }
        return result.value;
      } catch (cause) {
        if (cause instanceof RequestFailure) {
          throw new Error(cause.failure.facts?.reason ?? cause.message);
        }
        throw cause;
      }
    },
    fileRendererFor(nameOrPath) {
      const current = state.state.catalog;
      const extension = /\.[^./\\]+$/.exec(nameOrPath)?.[0].toLowerCase();
      return current.tag === "ready" && extension
        ? current.value.fileRenderers?.[extension]
        : undefined;
    },
    settings() {
      void state.state.revision;
      const current = state.state.catalog;
      return current.tag !== "ready"
        ? []
        : current.value.plugins.map((plugin) => {
          const choice = choices.requested(
            pluginChoiceKey({ method: "plugins.setEnabled", params: plugin }),
          );
          return {
            ...plugin,
            requested: choice?.method === "plugins.setEnabled"
              ? choice.params.enabled
              : undefined,
          };
        });
    },
    controls(id) {
      void state.state.revision;
      const current = state.state.catalog;
      return current.tag !== "ready" || !state.state.controlCatalog
        ? []
        : joinPluginControls(
          state.state.controlCatalog,
          state.state.controls,
          id,
        ).map((control) => {
          const choice = choices.requested(
            pluginChoiceKey({
              method: "plugins.control.set",
              params: { ...control, sessionID: id },
            }),
          );
          return {
            ...control,
            requested: choice?.method === "plugins.control.set"
              ? choice.params.on
              : undefined,
          };
        });
    },
    chooseControl(params) {
      if (!isSessionID(params.sessionID)) return;
      const choice: Choice = { method: "plugins.control.set", params };
      choices.choose(pluginChoiceKey(choice), choice);
    },
    setEnabled(source, pluginId, enabled) {
      const choice: Choice = {
        method: "plugins.setEnabled",
        params: { source, pluginId, enabled },
      };
      choices.choose(pluginChoiceKey(choice), choice);
    },
    receive(frame) {
      if (stopped) return;
      if (frame.t === "welcome") {
        epoch++;
        supported =
          frame.sidecar?.harness?.capabilities?.includes("plugins") === true;
        const nextPrincipal = frame.requests?.principal;
        const clear = shouldClearPluginControlsOnWelcome({
          supported,
          previousPrincipal: attachedPrincipal,
          nextPrincipal,
        });
        attachedPrincipal = supported ? nextPrincipal : undefined;
        state.update((draft) => {
          if (clear) {
            catalogEpoch = 0;
            controlsEpoch = 0;
            draft.catalog = { tag: supported ? "loading" : "unsupported" };
            draft.controls = undefined;
            draft.controlCatalog = undefined;
            draft.pendingControls = undefined;
          } else {
            if (draft.catalog.tag === "unsupported") {
              draft.catalog = { tag: "loading" };
            }
            draft.pendingControls = undefined;
          }
        });
        if (supported && nextPrincipal !== undefined) {
          choices.attach(
            connection.requests.clientID,
            nextPrincipal,
          );
        }
        if (supported) dataChanged({ t: "reconnect" });
        void refresh();
      } else if (frame.t === "plugins.snapshot") catalog(frame);
      else if (frame.t === "plugins.data") dataChanged(frame);
      else if (frame.t === "plugins.controls") {
        state.update((draft) => {
          if (
            catalogEpoch === epoch &&
            draft.catalog.tag === "ready" &&
            frame.catalogRevision < draft.catalog.value.revision
          ) return;
          const previous = controlsEpoch === epoch
            ? (draft.pendingControls ?? draft.controls)
            : draft.pendingControls;
          if (
            previous?.sessionID === frame.sessionID &&
            previous.catalogRevision > frame.catalogRevision
          ) return;
          const next = {
            ...frame,
            controls: frame.controls.map((item) => {
              const old = previous?.sessionID === frame.sessionID &&
                previous.controls.find((row) =>
                  row.source === item.source &&
                  row.pluginId === item.pluginId &&
                  row.controlId === item.controlId
                );
              return old && old.revision > item.revision
                ? { ...item, revision: old.revision, on: old.on }
                : item;
            }),
          };
          if (
            catalogEpoch === epoch &&
            draft.catalog.tag === "ready" &&
            draft.catalog.value.revision === frame.catalogRevision
          ) {
            draft.controls = next;
            draft.controlCatalog = draft.catalog.value;
            draft.pendingControls = undefined;
            controlsEpoch = epoch;
          } else draft.pendingControls = next;
        });
      }
    },
    refresh,
    onDataChanged(listener) {
      if (stopped) return () => {};
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    stop() {
      stopped = true;
      epoch++;
      choices.stop();
      dataListeners.clear();
    },
  };
}
