// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import { useCommandPorts } from "../keyboard/context.tsx";
import { useShellPorts } from "../shell/context.tsx";
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import ProjectSessions, {
  type ProjectSessionsProps,
} from "../components/ProjectSessions.tsx";
import PaneState from "../components/PaneState.tsx";
import { SessionsIcon } from "../components/ChromeIcons.tsx";
import { createEffect, createMemo, onCleanup, Show } from "solid-js";
import {
  createEntityStateStore,
  createListInteraction,
  createSessionTree,
  type ListInteraction,
  type ReadState,
  type ServerResources,
  type SessionListRow,
  snapshotSessionContents,
} from "@otk/client";
import { solidState } from "../state/binding.ts";

type SessionListProps =
  & Omit<
    ProjectSessionsProps,
    | "rows"
    | "state"
    | "loadingText"
    | "discoveredLamp"
    | "entities"
    | "query"
    | "onSearch"
    | "position"
    | "onPosition"
  >
  & {
    entities?: ProjectSessionsProps["entities"];
    discoveredLamp?: ProjectSessionsProps["discoveredLamp"];
    rows?(query: string): SessionListRow[];
    interaction?: ListInteraction;
    collection?(
      query: string,
    ): ReturnType<ServerResources["sessionCollection"]>;
    readout?(query: string): ReadState<SessionListRow[]>;
  };
export type { SessionListProps };

/** Bind a shipped or standalone collection to the data-only Sessions view. */
export function SessionList(
  props: SessionListProps,
): import("solid-js").Element {
  const local = props.interaction
    ? undefined
    : createListInteraction(solidState);
  const interaction = () => props.interaction ?? local!;
  const query = () => interaction().query;
  const standalone = props.entities ? undefined : createEntityStateStore({
    read: () =>
      props.project ? props.inbox(props.project.sidecarId).entities : undefined,
    factory: solidState,
  });
  onCleanup(() => standalone?.stop());
  if (standalone) {
    createEffect(() => {
      const project = props.project;
      return project && [
        props.inbox(project.sidecarId).entities,
        props.connected(project.sidecarId),
      ] as const;
    }, (input) => {
      if (!input) return;
      standalone.stale(!input[1]);
      standalone.observe("all", "historical");
    });
  }
  const hierarchy = props.collection ? undefined : createSessionTree();
  const collection = createMemo(() => props.collection?.(query()));
  const readout = createMemo((): ReadState<SessionListRow[]> => {
    if (props.readout) return props.readout(query());
    const answer = collection();
    if (answer) return props.page ? answer.discovered.state : answer.state;
    const project = props.project;
    const rows = project && (props.entries || props.rows)
      ? props.rows?.(query()) ?? hierarchy!.rows(
        (props.entries ?? []).filter((e) => e.sidecarId === project.sidecarId),
        props.inbox(project.sidecarId).tasks,
        project.directory,
        query(),
      )
      : [];
    const state = snapshotSessionContents(props.entries, rows);
    return { tag: state === "items" ? "ready" : state, value: rows };
  });
  const noRows: SessionListRow[] = [];
  return (
    <ProjectSessions
      {...props}
      state={readout()}
      rows={readout().value ?? noRows}
      query={query()}
      onSearch={(value) => interaction().search(value)}
      position={props.interaction}
      onPosition={(position) => props.interaction?.position(position)}
      loadingText={collection()?.progress.text}
      discoveredLamp={props.discoveredLamp ?? collection()?.discoveredLamp}
      discoveredDependencies={props.discoveredDependencies ??
        collection()?.discoveredDependencies}
      discoveredUnsentDrafts={props.discoveredUnsentDrafts ??
        collection()?.discoveredUnsentDrafts}
      entities={(id) => props.entities?.(id) ?? standalone!}
    />
  );
}

export function registerSessionsPanel(
  registry: SurfaceRegistry<PanelDefinition>,
): void {
  registry.register({
    id: "sessions",
    title: "Sessions",
    description: "Sessions - show this project's session tree.",
    icon: SessionsIcon,
    component: () => {
      const shell = useShellPorts(), { commands } = useCommandPorts();
      return (
        <Show
          fallback={
            <PaneState message="Choose a project to browse its sessions." />
          }
          when={shell.project() &&
            JSON.stringify([
              shell.project()!.sidecarId,
              shell.project()!.directory,
            ])}
          keyed
        >
          {(identity) => {
            const [sidecarId, directory] = parseJson(identity) as [
              string,
              string,
            ];
            const project = { sidecarId, directory };
            return (
              <SessionList
                project={project}
                now={shell.now()}
                disclosure={shell.disclosures}
                holdOrder={() => shell.holdTaskOrder?.(project) ?? (() => {})}
                collection={(query) => shell.sessionCollection(project, query)}
                metadata={(id) => shell.metadataEntry(sidecarId, id)}
                onRows={(keys, query) =>
                  shell.visibleRows(project, keys, query)}
                progress={shell.projectProgress(project)}
                entry={(id) => shell.entry(project.sidecarId, id)}
                executionOwner={(entry) =>
                  shell.executionOwner?.(sidecarId, entry)}
                onOpenOwnerDrain={(owner) =>
                  shell.openContainerDrain?.(sidecarId, owner)}
                interaction={shell.listInteraction(project)}
                selected={shell.selection()}
                rename={shell.rename}
                showCost={shell.toggles.state.prefs.showCost}
                inbox={(id) => shell.inbox(id).state.inbox}
                entities={(id) => shell.inbox(id).entities}
                connected={(id) =>
                  shell.servers().some((s) =>
                    s.id === id && s.status === "connected"
                  )}
                onOpen={(entry) =>
                  commands.run("session.open-target", {
                    sidecarId: entry.sidecarId,
                    sessionID: entry.id,
                  })}
                onCreate={(project) => commands.run("session.new", project)}
              />
            );
          }}
        </Show>
      );
    },
  });
}
