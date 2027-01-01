// SPDX-License-Identifier: LGPL-3.0-only
import type { ServerResources } from "./server-resources.ts";
import type { ClientSession, Selection } from "./session.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import type { ScopeRef, TranscriptDemand } from "./transcripts.ts";

export interface TranscriptScopes {
  update(
    value: {
      project?: ProjectSelection;
      selected?: Selection;
      pendingSelection?: Selection;
      screen: boolean;
    },
  ): void;
  interact(): void;
  stop(): void;
}
/** A route being opened, unless it is already the session on screen. */
export function incomingDemand(
  screen: boolean,
  selected: Selection | undefined,
  pending: Selection | undefined,
): Pick<TranscriptDemand, "incoming"> {
  if (
    !screen || !pending || pending.metadataOnly ||
    pending.sidecarId === selected?.sidecarId &&
      pending.sessionID === selected.sessionID
  ) return {};
  const { sidecarId, sessionID } = pending;
  return { incoming: { sidecarId, sessionID } };
}
/** Shared family metadata owns orientation; only selected/visible demand admits bodies. */
export function createTranscriptScopes(
  o: { resources: ServerResources; session: ClientSession },
): TranscriptScopes {
  const { resources, session } = o;
  let project: ProjectSelection | undefined,
    selected: Selection | undefined,
    pendingSelection: Selection | undefined,
    screen = true;
  let active: ScopeRef | undefined, stopped = false;
  let previous: unknown,
    previousProject: ProjectSelection | undefined,
    previousSelected: Selection | undefined,
    previousInterest: Selection | undefined,
    previousScreen: boolean | undefined;
  const update = () => {
    if (stopped) return;
    const input = project && resources.inbox(project.sidecarId).state.ready
      ? resources.tabSnapshot(project)
      : undefined;
    // Demand metadata for the accepted route even while its task membership
    // is pending. Body ownership below still follows the committed selection.
    const interest = pendingSelection ?? selected;
    if (
      input === previous &&
      project?.sidecarId === previousProject?.sidecarId &&
      project?.directory === previousProject?.directory &&
      selected?.sidecarId === previousSelected?.sidecarId &&
      selected?.sessionID === previousSelected?.sessionID &&
      selected?.metadataOnly === previousSelected?.metadataOnly &&
      interest?.sidecarId === previousInterest?.sidecarId &&
      interest?.sessionID === previousInterest?.sessionID &&
      screen === previousScreen
    ) return;
    previous = input;
    previousProject = project;
    previousSelected = selected;
    previousInterest = interest;
    previousScreen = screen;
    const tabs = project && input ? resources.tabs(project) : undefined;
    if (tabs && input) tabs.update(input);
    const task = selected && tabs?.taskFor(selected.sessionID);
    active = project && input && selected
      ? { ...project, ...(task ? { taskID: task.id } : {}) }
      : undefined;
    const target = selected && !selected.metadataOnly &&
        project?.sidecarId === selected.sidecarId && input
      ? { sidecarId: selected.sidecarId, sessionID: selected.sessionID }
      : undefined;
    // Crumbs borrow metadata from the same selector; they never acquire transcripts.
    resources.scope(
      project,
      selected ? [selected.sessionID] : [],
      interest,
      tabs?.crumbs().map((crumb) => crumb.id) ?? [],
    );
    session.demand({
      scope: active,
      sessions: target ? [target] : [],
      selected: screen ? selected : undefined,
      ...incomingDemand(screen, selected, pendingSelection),
    });
  };
  const release = resources.observe({
    frame(server, frame, accepted) {
      if (!accepted || project?.sidecarId !== server) return;
      if (frame.t === "index.snapshot" || frame.t === "index.patch") {
        if (resources.indexChanges(server)?.metadata.length) update();
      } else if (
        frame.t === "inbox.snapshot" || frame.t === "inbox.patch" ||
        frame.t === "inbox.entities" || frame.t === "approvals"
      ) update();
    },
  });
  return {
    update(value) {
      project = value.project;
      selected = value.selected;
      pendingSelection = value.pendingSelection;
      screen = value.screen;
      update();
    },
    interact() {
      if (active) session.transcripts.interact(active);
    },
    stop() {
      stopped = true;
      release();
    },
  };
}
