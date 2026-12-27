// SPDX-License-Identifier: LGPL-3.0-only
/** The shell's decision reactions: what the runtime re-observes when its
 * state changes (model catalog connection, rename observation, history
 * neighbours, branch-history selection, transcript scopes, the committed
 * session pane, the view observation and project tabs). Each reads only what
 * its decision depends on, through narrow ports, and acts through one owner
 * call. */
import { entityKey, type EntityState } from "@otk/protocol";
import type { ModelCatalogConnection } from "./model-catalog.ts";
import type { NavigationHistory } from "./navigation.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import type { Reaction } from "./reactions.ts";
import { route, type Selection } from "./session.ts";
import type { ShellNavigationState, ShellView } from "./shell-navigation.ts";
import type { TabInput } from "./tabs.ts";

/** The selected session's model catalog connects when its connection facts
 * (or the selection) change. */
export function modelCatalogReaction(o: {
  selection(): Selection | undefined;
  connection(target: Selection): ModelCatalogConnection;
  connect(): void;
}): Reaction<unknown[] | undefined> {
  return {
    read() {
      const selected = o.selection();
      if (!selected) return;
      const { key, connected, available } = o.connection(selected);
      return [selected, key, connected, available];
    },
    apply: () => o.connect(),
  };
}

/** An open rename re-observes its session's title and deletion. */
export function renameObservationReaction(o: {
  editing(): Selection | undefined;
  entry(target: Selection): { title?: string; deleted?: unknown } | undefined;
  observe(): void;
}): Reaction<unknown[]> {
  return {
    read() {
      const target = o.editing();
      const entry = target && o.entry(target);
      return [target, entry?.title, entry?.deleted];
    },
    apply: () => o.observe(),
  };
}

/** The sessions one step back and forward in navigation history. */
export function historyNeighbors(
  history: Pick<NavigationHistory, "back" | "forward">,
): Selection[] {
  return [history.back, history.forward].flatMap((entry) => {
    const selection = entry && entry !== "unrecorded" && route(entry.hash);
    return selection ? [selection] : [];
  });
}

/** Resources keep the history neighbours' metadata warm. */
export function historyNeighborsReaction(o: {
  history(): Pick<NavigationHistory, "back" | "forward">;
  neighbors(selections: readonly Selection[]): void;
}): Reaction<unknown[]> {
  return {
    read() {
      const { back, forward } = o.history();
      return [back, forward];
    },
    apply: ([back, forward]) =>
      o.neighbors(
        historyNeighbors({
          back: back as NavigationHistory["back"],
          forward: forward as NavigationHistory["forward"],
        }),
      ),
  };
}

/** Branch history follows the selected session. */
export function branchSelectionReaction(o: {
  selection(): Selection | undefined;
  select(target: Selection | undefined): void;
}): Reaction<[Selection | undefined]> {
  // By identity: a replaced selection is a new selection.
  return {
    read: () => [o.selection()],
    apply: ([target]) => o.select(target),
  };
}

/** Navigation settles an Open once the shell shows its session. */
export function paneObservationReaction(o: {
  session(): Selection | undefined;
  observe(session: Selection | undefined): void;
}): Reaction<[Selection | undefined]> {
  // By identity: a replaced selection is a new selection.
  return {
    read: () => [o.session()],
    apply: ([session]) => o.observe(session),
  };
}

export interface TranscriptScopeReading {
  project?: ProjectSelection;
  selected?: Selection;
  pendingSelection?: Selection;
  screen: boolean;
}

/** Transcript scopes follow the project, selection and pending selection.
 * Tab visibility gates seen acknowledgements, not ownership of the committed
 * reading window; settings deliberately replace that surface. */
export function transcriptScopeReaction(o: {
  navigation(): Pick<
    ShellNavigationState,
    "project" | "pendingSelection" | "settings"
  >;
  selection(): Selection | undefined;
  update(value: TranscriptScopeReading): void;
}): Reaction<TranscriptScopeReading> {
  return {
    read() {
      const state = o.navigation();
      return {
        project: state.project,
        selected: o.selection(),
        pendingSelection: state.pendingSelection,
        screen: !state.settings,
      };
    },
    apply: (value) => o.update(value),
  };
}

/** What the view observation reads; `presence`, `revisit` and
 * `destinationLoad` only wake it. */
export interface ViewReading extends ShellView {
  presence: number;
  revisit: number;
  destinationLoad: unknown;
}

/** The view observation's inputs, or none while an earlier branch is read
 * (reading it is not viewing the live session's terminal; the ordinary view
 * intent resumes with current facts when returning live). */
export function viewReading(o: {
  presence: number;
  navigation: Pick<
    ShellNavigationState,
    "revisit" | "destinationLoad" | "project" | "settings"
  >;
  viewingLive: boolean;
  selection: Selection | undefined;
  info(): { directory?: string } | undefined;
  selectedEntry(): { directory?: string } | undefined;
  loading: boolean;
  connected(sidecar: string): boolean;
  run(selected: Selection): EntityState | undefined;
}): ViewReading | undefined {
  const { navigation, presence } = o;
  const revisit = navigation.revisit;
  const destinationLoad = navigation.destinationLoad;
  if (!o.viewingLive) return;
  const selected = o.selection, data = o.info();
  const project = selected ? undefined : navigation.project;
  const sidecar = selected?.sidecarId ?? project?.sidecarId;
  const run = selected && o.run(selected);
  return {
    presence,
    revisit,
    destinationLoad,
    selected,
    directory: selected
      ? (data?.directory ?? o.selectedEntry()?.directory)
      : project?.directory,
    loading: o.loading,
    settings: navigation.settings,
    connected: !!sidecar && o.connected(sidecar),
    finish: run?.terminal ?? 0,
    runID: run?.runID,
    unseen: (run?.counts.unseen ?? 0) > 0,
  };
}

/** The view a reading describes, without its wake-up fields. */
export function shellView(reading: ViewReading): ShellView {
  const {
    presence: _presence,
    revisit: _revisit,
    destinationLoad: _destinationLoad,
    ...view
  } = reading;
  return view;
}

/** Navigation observes the visible view (seen acknowledgement, revisits,
 * presence regained). */
export function viewObservationReaction(o: {
  read(): ViewReading | undefined;
  observe(view: ShellView): void;
}): Reaction<ViewReading | undefined> {
  return {
    read: o.read,
    apply(value) {
      if (value) o.observe(shellView(value));
    },
  };
}

/** The session entity a selection's view observes. */
export function selectedRun(
  entities: (server: string) => { get(key: string): EntityState | undefined },
  selected: Selection,
): EntityState | undefined {
  return entities(selected.sidecarId).get(
    entityKey("session", selected.sessionID),
  );
}

/** The current project's tabs follow its tab input and the selection. */
export function tabSyncReaction(o: {
  project(): ProjectSelection | undefined;
  snapshot(project: ProjectSelection): TabInput;
  selection(): Selection | undefined;
  sync(project: ProjectSelection, input: TabInput, selected?: Selection): void;
}): Reaction<unknown[] | undefined> {
  return {
    read() {
      const p = o.project();
      if (!p) return;
      const input = o.snapshot(p);
      return [
        p,
        p.sidecarId,
        p.directory,
        input,
        input.entries,
        input.taskActivity,
        ...Object.values(input.inbox),
        o.selection(),
      ];
    },
    apply(value) {
      if (!value) return;
      const [p, , , input] = value as [ProjectSelection, ...unknown[]];
      o.sync(p, input as TabInput, value.at(-1) as Selection | undefined);
    },
  };
}
