// SPDX-License-Identifier: LGPL-3.0-only
import {
  pluginAssetUrl,
  type PluginCatalogState,
  type PluginDataChange,
  type PluginPanelView,
} from "@otk/client";
import type { IndexEntry, PluginSource, TaskRecord } from "@otk/protocol";
import type { PanelViewState } from "../registries/shell.ts";

/** A missing saved plugin view remains owned by its catalog through loading or failure. */
export function pluginPanelViewState(
  viewId: string,
  catalog: PluginCatalogState,
  refresh: () => Promise<void>,
): PanelViewState {
  if (!viewId.startsWith("plugin:")) return;
  if (catalog.tag === "loading") return "loading";
  if (catalog.tag === "failed") {
    return {
      message: "Plugins could not be loaded.",
      retry: () => {
        void refresh();
      },
    };
  }
}

export interface PluginPanelSession {
  sidecarId: string;
  sessionID: string;
  projectID?: string;
  taskID?: string;
  directory?: string;
}
export interface PluginPanelProject {
  sidecarId: string;
  projectKey: string;
  directory: string;
  name?: string;
}
export interface PluginPanelTask {
  sidecarId: string;
  taskID: string;
  name: string;
  directory: string;
  projectKey: string;
}
export function pluginPanelSession(
  sidecarId: string,
  selected: { sidecarId: string; sessionID: string } | undefined,
  entry: IndexEntry | undefined,
): PluginPanelSession | undefined {
  if (!selected || selected.sidecarId !== sidecarId) return;
  return {
    sidecarId,
    sessionID: selected.sessionID,
    projectID: entry?.projectID,
    taskID: entry?.hierarchy?.taskID,
    directory: entry?.directory,
  };
}
export function pluginPanelTask(
  sidecarId: string,
  project: { sidecarId: string; directory: string } | undefined,
  task: TaskRecord | undefined,
): PluginPanelTask | undefined {
  if (!project || project.sidecarId !== sidecarId || !task) return;
  return {
    sidecarId,
    taskID: task.id,
    name: task.name,
    directory: task.directory,
    projectKey: project.directory,
  };
}
export interface PluginPanelContext {
  readonly panelId: string;
  readonly pluginId: string;
  readonly source: PluginSource;
  session(): PluginPanelSession | undefined;
  onSessionChange(
    listener: (session: PluginPanelSession | undefined) => void,
  ): () => void;
  project(): PluginPanelProject | undefined;
  onProjectChange(
    listener: (project: PluginPanelProject | undefined) => void,
  ): () => void;
  task(): PluginPanelTask | undefined;
  onTaskChange(
    listener: (task: PluginPanelTask | undefined) => void,
  ): () => void;
  call(method: string, params?: unknown): Promise<unknown>;
  onDataChanged(listener: (change: PluginDataChange) => void): () => void;
  openFile(path: string, line?: number): Promise<void>;
  assetUrl(path: string): string;
  readonly signal: AbortSignal;
  onDispose(dispose: () => void): void;
}
export interface PluginPanelModule {
  mountPanel?(
    root: HTMLElement,
    ctx: PluginPanelContext,
  ): void | (() => void) | Promise<void | (() => void)>;
}
export interface PluginModuleLoader {
  loadModule(url: string): Promise<PluginPanelModule>;
  loadStyle(url: string): Promise<string>;
}
/** Keep keyed view factories stable while unrelated catalog status is replaced. */
export function createPanelDefinitions<T>(
  create: (sidecarId: string, panel: PluginPanelView) => T,
) {
  const cache = new Map<string, T>();
  return function definitions(
    sidecarId: string,
    panels: readonly PluginPanelView[],
  ): T[] {
    const current = new Set<string>();
    const result = panels.map((panel) => {
      const key = JSON.stringify([
        sidecarId,
        panel.source,
        panel.pluginId,
        panel.id,
        panel.digest,
      ]);
      current.add(key);
      if (!cache.has(key)) cache.set(key, create(sidecarId, panel));
      return cache.get(key)!;
    });
    for (const key of cache.keys()) if (!current.has(key)) cache.delete(key);
    return result;
  };
}
export function panelDataMatches(
  panel: Pick<PluginPanelView, "source" | "pluginId">,
  change: PluginDataChange,
): boolean {
  return change.t === "reconnect" ||
    (change.source === panel.source && change.pluginId === panel.pluginId);
}
/** A mount attempt owns imports, styles, callbacks and async cleanup as one lifetime. */
export function mountPluginPanel(options: {
  root: HTMLElement;
  api: URL;
  panel: PluginPanelView;
  loader: PluginModuleLoader;
  context(
    lifetime: Pick<PluginPanelContext, "signal" | "onDispose" | "assetUrl">,
  ): PluginPanelContext;
  loaded(): void;
  failed(cause: unknown): void;
}): { ready: Promise<void>; dispose(): void } {
  const abort = new AbortController(), disposers: (() => void)[] = [];
  function onDispose(dispose: () => void): void {
    if (abort.signal.aborted) dispose();
    else disposers.push(dispose);
  }
  function dispose(): void {
    if (abort.signal.aborted) return;
    abort.abort();
    for (const stop of disposers.splice(0).reverse()) {
      try {
        stop();
      } catch (cause) {
        console.error("Plugin panel cleanup", cause);
      }
    }
    options.root.replaceChildren();
  }
  const assetUrl = (path: string) =>
    pluginAssetUrl(
      options.api,
      options.panel.source,
      options.panel.pluginId,
      options.panel.digest,
      path,
    );
  async function mount(): Promise<void> {
    try {
      const [module, css] = await Promise.all([
        options.loader.loadModule(assetUrl(options.panel.clientEntry)),
        options.panel.styles
          ? options.loader.loadStyle(assetUrl(options.panel.styles))
          : undefined,
      ]);
      if (abort.signal.aborted) return;
      if (typeof module.mountPanel !== "function") {
        throw new Error("Plugin client must export mountPanel(root, ctx)");
      }
      if (css !== undefined) {
        const style = options.root.ownerDocument.createElement("style");
        style.textContent = `@scope { ${css}\n}`;
        options.root.append(style);
      }
      const cleanup = await module.mountPanel(
        options.root,
        options.context({ signal: abort.signal, onDispose, assetUrl }),
      );
      if (typeof cleanup === "function") onDispose(cleanup);
      if (!abort.signal.aborted) options.loaded();
    } catch (cause) {
      if (abort.signal.aborted) return;
      dispose();
      options.failed(cause);
    }
  }
  return { ready: mount(), dispose };
}
