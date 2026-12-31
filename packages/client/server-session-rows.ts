// SPDX-License-Identifier: LGPL-3.0-only
import {
  discoveredRootID,
  entityKey,
  entityRetainsVisibility,
  type SessionStructure,
  taskEntityID,
} from "@otk/protocol";
import type { ReadState } from "./collection-state.ts";
import {
  discoveredMembership,
  discoveredScopes,
} from "./discovered-membership.ts";
import { combinedLamp, lamp } from "./entity-state.ts";
import type { InboxModel } from "./inbox.ts";
import type { ProjectSelection } from "./project-navigation.ts";
import type { createProjectProjection } from "./project-projection.ts";
import type { ServerResources } from "./server-resources.ts";
import type { createSessionLists } from "./session-lists.ts";
import {
  createSessionTree,
  discoveredSessionRows,
  type SessionListRow,
} from "./session-tree.ts";
import type { Selection } from "./session.ts";
import type { ClientTabs, TabInput } from "./tabs.ts";

const noSessionRows: SessionListRow[] = [];

/** Whether a project's session collection is revalidating already-covered or
 * cached content without letting an uncovered empty secondary worktree scope
 * downgrade `projectContents` back to `"loading"`. */
export function isCollectionRefreshing(
  tasksKnown: boolean,
  primaryDirectory: string,
  lists: readonly {
    input: { directory: string };
    confirmed: boolean;
    refreshing: boolean;
  }[],
): boolean {
  if (!tasksKnown || !lists.length) return false;
  if (lists.every((page) => page.confirmed || page.refreshing)) return true;
  const primary = lists.find((page) =>
    page.input.directory === primaryDirectory
  );
  return !!primary && (primary.confirmed || primary.refreshing);
}

export function createServerSessionRows(o: {
  preview?(
    project: ProjectSelection,
    entries: ReadonlyMap<string, SessionStructure>,
    tasks: readonly import("@otk/protocol").TaskRecord[],
    roster: ReadonlyMap<string, import("@otk/protocol").DiscoveredRoot>,
  ): ReturnType<typeof import("./task-actions.ts").previewTaskMembership>;
  listOwner(id: string): ReturnType<typeof createSessionLists>;
  listsFor(
    project: ProjectSelection,
    query?: string,
  ): ReturnType<ReturnType<typeof createSessionLists>["get"]>[];
  tabInput(project: ProjectSelection): TabInput;
  tabs(project: ProjectSelection): ClientTabs;
  inbox(id: string): InboxModel;
  projectOwner(
    id: string,
  ): Pick<ReturnType<typeof createProjectProjection>, "scopes">;
  selection(): Selection | undefined;
  visible(): { project: ProjectSelection; sessions: string[] } | undefined;
  crumbs(): string[];
  rows(): { project: ProjectSelection; rows: readonly string[] } | undefined;
}): ServerResources["sessionCollection"] {
  const { listOwner, listsFor, tabInput, tabs, inbox, projectOwner } = o;
  const trees = new Map<string, ReturnType<typeof createSessionTree>>();
  const discoveredTrees = new WeakMap<
    ReturnType<typeof createSessionTree>,
    ReturnType<typeof createSessionTree>
  >();
  const rowFacts = new WeakMap<SessionListRow[], {
    count: number;
    beforeAnswer: SessionListRow[];
  }>();
  const listContexts = new WeakMap<TabInput, {
    scope: string;
    values: (SessionStructure & { retained: boolean })[];
  }>();
  const listContext = (p: ProjectSelection) => {
    const input = tabInput(p);
    const sidebar = o.rows();
    const selected = o.selection(), visible = o.visible(), crumbs = o.crumbs();
    const rowIDs = sidebar?.project.sidecarId === p.sidecarId &&
        sidebar.project.directory === p.directory
      ? sidebar.rows
      : [];
    const scope = JSON.stringify([
      selected?.sidecarId === p.sidecarId ? selected.sessionID : null,
      visible?.project.sidecarId === p.sidecarId &&
        visible.project.directory === p.directory
        ? [visible.sessions, crumbs]
        : null,
      rowIDs,
    ]);
    const previous = listContexts.get(input);
    if (previous?.scope === scope) return previous.values;
    const scopes = new Set(input.directories ?? [p.directory]);
    const candidates = input.context ?? input.entries;
    const values = new Map(candidates.map((entry) => [entry.id, entry]));
    const required = new Set(
      input.inbox.tasks.filter((task) =>
        (input.directories ?? [p.directory]).includes(task.directory)
      )
        .flatMap((task) => task.sessions),
    );
    if (selected?.sidecarId === p.sidecarId) required.add(selected.sessionID);
    if (
      visible?.project.sidecarId === p.sidecarId &&
      visible.project.directory === p.directory
    ) {
      for (const id of [...visible.sessions, ...crumbs]) required.add(id);
    }
    for (const id of rowIDs) required.add(id);
    for (const entry of candidates) {
      const member = entry.hierarchy?.membership;
      if (
        !scopes.has(entry.directory) &&
        !(member?.kind === "assigned" && scopes.has(member.taskDirectory))
      ) {
        continue;
      }
      if (
        entry.deleted ||
        entityRetainsVisibility(
          input.entities?.get(entityKey("session", entry.id)),
        )
      ) {
        required.add(entry.id);
      }
    }
    for (const id of required) {
      const entry = values.get(id);
      if (entry?.parentID && values.has(entry.parentID)) {
        required.add(entry.parentID);
      }
    }
    const context = [...required].flatMap((id) => {
      const entry = values.get(id);
      return entry
        ? [{
          id: entry.id,
          directory: entry.directory,
          title: entry.title,
          timeCreated: entry.timeCreated,
          parentID: entry.parentID,
          retained: !!entry.deleted,
          hierarchy: entry.hierarchy,
        }]
        : [];
    });
    listContexts.set(input, { scope, values: context });
    return context;
  };
  const sessionCollection = (
    p: ProjectSelection,
    query?: string,
  ) => {
    const lists = listsFor(p, query),
      key = JSON.stringify([p.sidecarId, p.directory]);
    let tree = trees.get(key);
    if (!tree) trees.set(key, tree = createSessionTree());
    const input = tabInput(p), model = tabs(p);
    model.update(input);
    const taskOrder = model.taskTabs().map((tab) => tab.id);
    const owner = listOwner(p.sidecarId);
    const tasksKnown =
      inbox(p.sidecarId).projectTasks(input.directory) !== undefined;
    const answered = tasksKnown && lists.every((page) => owner.confirmed(page));
    const refreshing = isCollectionRefreshing(
      tasksKnown,
      input.directory,
      lists.map((page) => ({
        input: page.input,
        confirmed: owner.confirmed(page),
        refreshing: owner.refreshing(page),
      })),
    );
    const failed = lists.map((list) => list.readout).find((read) =>
      read.tag === "failed"
    );
    const snapshot = (
      value: SessionListRow[] | undefined,
      count: number,
    ): ReadState<SessionListRow[]> =>
      failed
        ? { tag: "failed", cause: failed.cause, value }
        : !answered || !value
        ? { tag: "loading", value, ...(refreshing ? { refreshing: true } : {}) }
        : { tag: count ? "ready" : "empty", value };
    const entities = input.entities ?? model.entities();
    const scopes = discoveredScopes(input.directory, input.directories);
    const entries = new Map<string, SessionStructure>();
    for (const list of lists) {
      for (const entry of owner.structures(list, listContext(p))) {
        entries.set(entry.id, entry);
      }
    }
    const directories = projectOwner(p.sidecarId).scopes(input.directory);
    const published = discoveredMembership(entities, scopes);
    const preview = o.preview?.(p, entries, input.inbox.tasks, published);
    const membership = preview?.roster ?? published;
    // The roster owns grouping, not acquisition, order or viewport size.
    const ordered = model.orderRows(tree.rows(
      [...(preview?.entries ?? entries).values()],
      preview?.tasks ?? input.inbox.tasks,
      p.directory,
      query,
      directories,
      taskOrder,
      membership,
    ));
    const rows = preview
      ? ordered.map((row) =>
        row.kind === "session" && preview.pending.has(row.id)
          ? { ...row, unsettled: true as const }
          : row
      )
      : ordered;
    let facts = rowFacts.get(rows);
    if (!facts) {
      const ungrouped = rows.some((row) =>
        row.kind === "session" && !row.group
      );
      const count = rows.reduce(
        (count, row) => count + Number(row.kind === "session" || !!row.group),
        0,
      );
      facts = {
        count,
        beforeAnswer: ungrouped ? rows : rows.filter((row) => !!row.group),
      };
      rowFacts.set(rows, facts);
    }
    // Native pages on a cold route are not last-good grouped rows. The
    // independent task answer must admit them before the sidebar paints them.
    const visible = tasksKnown
      ? answered || refreshing ? rows : facts.beforeAnswer
      : undefined;
    return {
      state: snapshot(visible, facts.count),
      // The synthetic heading is not evidence of an empty ungrouped list.
      rows: visible ?? noSessionRows,
      get discoveredLamp() {
        return combinedLamp(entities, scopes);
      },
      get discoveredDependencies() {
        if (entities.isStale) return undefined;
        return scopes.reduce(
          (sum, key) => sum + (entities.get(key)?.dependencies ?? 0),
          0,
        ) || undefined;
      },
      get discoveredUnsentDrafts() {
        if (entities.isStale) return undefined;
        return scopes.reduce(
          (sum, key) => sum + (entities.get(key)?.unsentDrafts ?? 0),
          0,
        ) || undefined;
      },
      get discovered() {
        let indexed = discoveredTrees.get(tree!);
        if (!indexed) discoveredTrees.set(tree!, indexed = createSessionTree());
        const context = [...new Map(
          [...entries.values(), ...input.context ?? []].map((
            entry,
          ) => [entry.id, entry]),
        ).values()].filter((entry) => {
          const root = discoveredRootID(entry.hierarchy);
          return root && root !== entry.id && membership.has(root);
        });
        // The page can search the entire known scalar roster and mount only
        // its viewport. Native pages enrich helpers, not root membership.
        const families = indexed.rows(
          [...membership.values(), ...context],
          [],
          p.directory,
          query,
          directories,
          undefined,
          membership,
        );
        const rows = discoveredSessionRows(families, (id) => ({
          status: lamp(
            entities,
            entityKey("task", taskEntityID("session", id)),
          ),
          time: membership.get(id)?.timeUpdated ?? 0,
        }));
        return {
          rows,
          state: snapshot(rows, rows.length),
        };
      },
      progress: owner.progress(lists.find((page) => page.loading) ?? lists[0]),
    };
  };
  return sessionCollection;
}
