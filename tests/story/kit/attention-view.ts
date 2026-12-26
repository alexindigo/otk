// SPDX-License-Identifier: LGPL-3.0-only
/** What one page tells the user about work, read from the owners its views
 * read: the project row, the task's tab, the open session's crumb, the
 * Subagents pill, the badge, and the alerts it raises and takes back. */
import {
  entityState,
  globalAttention,
  helperCountsLabel,
  NotificationTriggers,
  projectTabStrip,
  taskHelpers,
} from "@otk/client";
import { entityKey, taskEntityID } from "@otk/protocol";
import type { ClientPage } from "./client-page.ts";

export interface AttentionView {
  /** A task's surfaces as `project | tab | pill | badge`. */
  told(taskID: string): string;
  /** The open session's trail, each crumb with its lamp. */
  crumbs(): string[];
  /** Alerts raised (`+kind session`) and taken back (`-kind session`) since
   * the last read, in order. */
  alerts(): string[];
  stop(): void;
}

export function attentionView(
  page: ClientPage,
  project: { sidecarId: string; directory: string },
): AttentionView {
  const { resources } = page.client;
  const { sidecarId, directory } = project;
  const heard: string[] = [];
  const raised = new Map<string, string>();
  const triggers = new NotificationTriggers(
    (note, previous) => {
      const alert = `${note.kind} ${note.sessionRef?.session}`;
      raised.set(note.id, alert);
      // A later fact about the same alert updates it silently.
      if (!previous) heard.push(`+${alert}`);
    },
    (id) => {
      const alert = raised.get(id);
      if (raised.delete(id)) heard.push(`-${alert}`);
    },
  );
  let releaseEntries: (() => void) | undefined;
  // As the application does: observe from the server's first accepted frame.
  const release = resources.observe({
    frame(id, frame, accepted) {
      if (id !== sidecarId || !accepted) return;
      releaseEntries ??= resources.observeEntries(
        id,
        (changes) => triggers.entriesChanged(id, changes),
      );
      if (frame.t === "welcome") triggers.reset(id);
    },
  });
  return {
    told(taskID) {
      const store = resources.entities(sidecarId);
      const tab = projectTabStrip(
        resources.tabs(project).tabs(),
        resources.taskActions(project).tabs,
      ).tasks.find(({ id }) => id === taskID);
      const helpers = taskHelpers(
        store,
        entityKey("task", taskEntityID("task", taskID)),
      );
      return [
        entityState(store, entityKey("project", directory)),
        tab ? tab.lamp.state : "no tab",
        helperCountsLabel(helpers?.counts) || "no helpers",
        globalAttention([store]),
      ].join(" | ");
    },
    crumbs: () =>
      resources.tabs(project).taskNavigation().crumbs.map((crumb) =>
        `${"waiting" in crumb ? "new session" : crumb.key} ${crumb.lamp.state}`
      ),
    alerts: () => heard.splice(0),
    stop() {
      release();
      releaseEntries?.();
      triggers.stop();
    },
  };
}
