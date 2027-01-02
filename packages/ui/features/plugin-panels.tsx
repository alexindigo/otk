// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, createSignal, Show } from "solid-js";
import type {
  CommandHub,
  FileFacts,
  Plugins,
  ProjectSelection,
  Selection,
  SidecarConnection,
} from "@otk/client";
import { failureFeedback, FailurePresenter, type Feedback } from "@otk/client";
import type { IndexEntry, TaskRecord } from "@otk/protocol";
import type {
  PanelDefinition,
  PanelViewState,
  SurfaceRegistry,
} from "../registries/shell.ts";
import {
  createPanelDefinitions,
  mountPluginPanel,
  panelDataMatches,
  type PluginModuleLoader,
  type PluginPanelContext,
  type PluginPanelProject,
  type PluginPanelSession,
  pluginPanelSession,
  type PluginPanelTask,
  pluginPanelTask,
  pluginPanelViewState,
} from "./plugin-panel.ts";
import type { PluginPanelView } from "@otk/client";
import { PluginPanelIcon } from "../components/ChromeIcons.tsx";
import { useOperationReporter } from "../keyboard/context.tsx";
import { OperationFailure } from "@otk/protocol";
import PaneState from "../components/PaneState.tsx";
import ScrollRegion from "../components/ScrollRegion.tsx";
import "./plugin-panels.css" with { type: "text" };

export type {
  PluginModuleLoader,
  PluginPanelContext,
  PluginPanelModule,
  PluginPanelProject,
  PluginPanelSession,
  PluginPanelTask,
} from "./plugin-panel.ts";
interface PluginPanelsPorts {
  registry: SurfaceRegistry<PanelDefinition>;
  loader: PluginModuleLoader;
  sidecar(): string;
  connection(id: string): SidecarConnection;
  plugins(id: string): Plugins;
  selection(): Selection | undefined;
  project(): ProjectSelection | undefined;
  task(): TaskRecord | undefined;
  entry(sidecarId: string, sessionID: string): IndexEntry | undefined;
  projectLabel(sidecarId: string, directory: string): string;
  fileFacts(id: string): FileFacts;
  commands: CommandHub;
}
function PluginPanel(
  props: {
    ports: PluginPanelsPorts;
    sidecarId: string;
    panel: PluginPanelView;
  },
) {
  const { ports, sidecarId, panel } = props;
  const [attempt, setAttempt] = createSignal(0);
  const [state, setState] = createSignal<
    { loading: boolean; error?: Feedback }
  >({
    loading: true,
  });
  const sessionListeners = new Set<
    (value: PluginPanelSession | undefined) => void
  >();
  const projectListeners = new Set<
    (value: PluginPanelProject | undefined) => void
  >();
  const taskListeners = new Set<(value: PluginPanelTask | undefined) => void>();
  const report = useOperationReporter();
  let root!: HTMLDivElement;
  function session(): PluginPanelSession | undefined {
    const selected = ports.selection();
    return pluginPanelSession(
      sidecarId,
      selected,
      selected?.sidecarId === sidecarId
        ? ports.entry(sidecarId, selected.sessionID)
        : undefined,
    );
  }
  function task(): PluginPanelTask | undefined {
    return pluginPanelTask(sidecarId, ports.project(), ports.task());
  }
  function project(): PluginPanelProject | undefined {
    const selected = ports.project();
    if (!selected || selected.sidecarId !== sidecarId) return;
    return {
      ...selected,
      projectKey: selected.directory,
      name: ports.projectLabel(sidecarId, selected.directory),
    };
  }
  createEffect(() => JSON.stringify(session()), () => {
    for (const listener of sessionListeners) listener(session());
  });
  createEffect(() => JSON.stringify(project()), () => {
    for (const listener of projectListeners) listener(project());
  });
  createEffect(() => JSON.stringify(task()), () => {
    for (const listener of taskListeners) listener(task());
  });
  async function openFile(path: string, line?: number): Promise<void> {
    const selected = session();
    try {
      if (!selected) throw new Error("Select a session to open a file.");
      const fact = await ports.fileFacts(sidecarId).resolve(
        selected.sessionID,
        path,
      );
      if (fact?.status !== "file" || fact.outside) {
        throw new Error("File is unavailable or outside allowed folders.");
      }
      await ports.commands.run("file.open", {
        ...selected,
        fact,
        mention: {
          raw: path,
          path,
          line: line === undefined ? undefined : { start: line, end: line },
        },
      });
    } catch (cause) {
      const failure = new OperationFailure(
        "rejected",
        "file-unavailable",
        cause,
        {
          actionLabel: "Open preview",
          reason: cause instanceof Error
            ? cause.message
            : "File is unavailable",
          target: selected,
        },
      );
      report(failure);
      throw failure;
    }
  }
  function context(
    lifetime: Pick<PluginPanelContext, "signal" | "onDispose" | "assetUrl">,
  ): PluginPanelContext {
    function subscribe<T>(
      listeners: Set<(value: T) => void>,
      listener: (value: T) => void,
    ): () => void {
      if (lifetime.signal.aborted) return () => {};
      listeners.add(listener);
      const stop = () => {
        listeners.delete(listener);
      };
      lifetime.onDispose(stop);
      return stop;
    }
    return {
      ...lifetime,
      panelId: panel.id,
      pluginId: panel.pluginId,
      source: panel.source,
      session,
      project,
      task,
      openFile,
      onSessionChange: (listener) => subscribe(sessionListeners, listener),
      onProjectChange: (listener) => subscribe(projectListeners, listener),
      onTaskChange: (listener) => subscribe(taskListeners, listener),
      call(method, params) {
        lifetime.signal.throwIfAborted();
        return ports.plugins(sidecarId).callPanel(
          panel.source,
          panel.pluginId,
          method,
          params,
          lifetime.signal,
        );
      },
      onDataChanged(listener) {
        if (lifetime.signal.aborted) return () => {};
        const stop = ports.plugins(sidecarId).onDataChanged((change) => {
          if (panelDataMatches(panel, change)) listener(change);
        });
        lifetime.onDispose(stop);
        return stop;
      },
    };
  }
  createEffect(attempt, () => {
    setState({ loading: true });
    const mounted = mountPluginPanel({
      root,
      panel,
      api: ports.connection(sidecarId).base,
      loader: ports.loader,
      context,
      loaded: () => setState({ loading: false }),
      failed: (cause) =>
        setState({
          loading: false,
          error: failureFeedback(cause, new FailurePresenter(), (id, cause) =>
            console.error("Plugin panel", id, cause), {
            actionLabel: "Loading plugin panel",
            reason: "The plugin panel could not be loaded.",
          }),
        }),
    });
    return mounted.dispose;
  });
  return (
    <ScrollRegion class="otk-plugin-panel-host">
      <Show when={state().loading}>
        <PaneState message="Loading panel..." />
      </Show>
      <Show when={state().error}>
        {(error) => (
          <PaneState
            feedback={{
              ...error(),
              action: {
                label: "Retry",
                run: () => setAttempt((value) => value + 1),
              },
            }}
          />
        )}
      </Show>
      <div class="otk-plugin-panel-root" data-otk-keyboard="local" ref={root} />
    </ScrollRegion>
  );
}
export function registerPluginPanels(
  ports: PluginPanelsPorts,
): { dispose(): void; viewState(viewId: string): PanelViewState } {
  const definitions = createPanelDefinitions<PanelDefinition>((
    sidecarId,
    panel,
  ) => ({
    id: panel.panelKey,
    title: panel.title,
    description: panel.description,
    icon: () => (
      <PluginPanelIcon name={panel.icon} dataUri={panel.iconDataUri} />
    ),
    component: () => (
      <PluginPanel ports={ports} sidecarId={sidecarId} panel={panel} />
    ),
  }));
  const dispose = ports.registry.contribute(() => {
    const id = ports.sidecar();
    return definitions(id, ports.plugins(id).panels());
  });
  return {
    dispose,
    viewState(viewId) {
      const plugins = ports.plugins(ports.sidecar());
      return pluginPanelViewState(
        viewId,
        plugins.catalog,
        () => plugins.refresh(),
      );
    },
  };
}
