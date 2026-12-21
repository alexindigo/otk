// SPDX-License-Identifier: LGPL-3.0-only
// Legacy scenario knobs describe the fake server's positive evidence. Production
// consumers receive only this server projection, never these status-based knobs.
import type {
  EntityState,
  InboxSnapshot,
  IndexMetadata,
  Supervision,
} from "@otk/protocol";
import {
  discoveredRoot,
  discoveredRootID,
  entityKey,
  projectSessionHierarchy,
  publishedTaskGroups,
  rollupStatus,
  taskEntityID,
} from "@otk/protocol";
import * as inbox from "../inbox.ts";
import { createTabs as tabs, type TabInput } from "../tabs.ts";
import { taskBreadcrumbs as crumbs } from "../task-breadcrumbs.ts";
export * from "../inbox.ts";
export const unread = (entry: IndexMetadata, value: InboxSnapshot) =>
  inbox.unread(entry, projected([entry], value));
export type * from "../tabs.ts";
export type * from "../task-breadcrumbs.ts";

const displayed = (s?: Supervision) =>
  s?.state === "needsYou"
    ? "blocked"
    : s?.state === "finishedUnseen"
    ? "finished"
    : s?.state ?? "none";
/** Fake-server entity publication for legacy scenario knobs, not a client fallback. */
export function entitySnapshot(
  value: Pick<InboxSnapshot, "supervision">,
  entries?: readonly (IndexMetadata & inbox.OperationAttention)[],
) {
  const byID = new Map(entries?.map((entry) => [entry.id, entry]));
  return Object.fromEntries(
    Object.entries(value.supervision ?? {}).map(
      ([id, verdict]): [string, EntityState] => {
        const entry = byID.get(id);
        const activity = entry?.activity?.work;
        const state = entry?.deleted
          ? "none"
          : entry?.operationStatus ?? displayed(value.supervision?.[id]);
        return [entityKey("session", id), {
          kind: "session",
          id,
          state,
          previous: state,
          terminal: verdict.terminal,
          outcome: verdict.outcome,
          terminalOrigin: verdict.terminalOrigin,
          evidence: {
            failure: verdict.terminalFailure,
            helper: verdict.state === "finishedUnseen" ? "finished" : undefined,
            work: activity
              ? activity.fresh && activity.keys.length > 0
              : verdict.state === "working",
            permissions: 0,
            questions: 0,
            descendants: { working: 0, blocked: 0, finished: 0, unseen: 0 },
          },
          counts: {
            blocked: Number(state === "blocked"),
            working: Number(state === "working"),
            finished: Number(state === "finished"),
            unseen: Number(verdict.unseen ?? false),
          },
        }];
      },
    ),
  );
}

export const sessionEntity = (id: string, value: Supervision): EntityState =>
  entitySnapshot({ supervision: { [id]: value } })[entityKey("session", id)];

export function projected(
  entries: readonly (IndexMetadata & inbox.OperationAttention)[],
  value: Pick<InboxSnapshot, "seen" | "finishes" | "supervision" | "entities">,
) {
  const supervision = Object.fromEntries(
    entries.map((entry): [string, Supervision] => {
      const terminal = value.finishes[entry.id] ?? 0;
      return [
        entry.id,
        value.supervision?.[entry.id] ?? {
          terminal,
          unseen: !entry.deleted && terminal > (value.seen[entry.id] ?? 0),
          state: entry.deleted
            ? "none"
            : entry.attention.permissions + entry.attention.questions > 0 ||
                entry.attention.error
            ? "needsYou"
            : entry.status !== "idle"
            ? "working"
            : terminal > (value.seen[entry.id] ?? 0)
            ? "finishedUnseen"
            : "none",
        },
      ];
    }),
  );
  return {
    ...value,
    supervision,
    entities: {
      ...entitySnapshot({ supervision }, entries),
      ...value.entities,
    },
  };
}
export const inboxStatus = (
  entry: IndexMetadata & inbox.OperationAttention,
  value: Pick<InboxSnapshot, "seen" | "finishes" | "supervision" | "entities">,
) =>
  projected([entry], value).entities[entityKey("session", entry.id)]?.state ??
    "none";
export const rollup = (
  entries: readonly (IndexMetadata & inbox.OperationAttention)[],
  value: Pick<InboxSnapshot, "seen" | "finishes" | "supervision" | "entities">,
) => rollupStatus(...entries.map((entry) => inboxStatus(entry, value)));
export const inboxProjects: typeof inbox.inboxProjects = (
  entries,
  value,
  ...args
) => {
  const replica = projected(entries, value);
  const directories = new Set([
    ...entries.map((entry) => entry.directory),
    ...Object.keys(value.summaries ?? {}),
  ]);
  for (const directory of directories) {
    const key = entityKey("project", directory);
    if (replica.entities[key]) continue;
    const members = entries.filter((entry) => entry.directory === directory)
      .map((entry) => replica.entities[entityKey("session", entry.id)]).filter(
        Boolean,
      );
    const summary = value.summaries?.[directory];
    const state = summary?.status ??
      rollupStatus(...members.map((member) => member.state));
    replica.entities[key] = {
      kind: "project",
      id: directory,
      state,
      previous: state,
      counts: {
        blocked: members.reduce((n, v) => n + v.counts.blocked, 0),
        working: members.reduce((n, v) => n + v.counts.working, 0),
        finished: members.reduce((n, v) => n + v.counts.finished, 0),
        unseen: summary?.unseenCount ??
          members.reduce((n, v) => n + v.counts.unseen, 0),
      },
    };
  }
  return inbox.inboxProjects(entries, { ...value, ...replica }, ...args);
};
export function fixtureEntries<T extends IndexMetadata>(
  rows: readonly T[],
  tasks: readonly import("@otk/protocol").TaskRecord[],
  context: readonly IndexMetadata[] = rows,
): T[] {
  const nodes = projectSessionHierarchy(context, tasks);
  return rows.map((row) => ({
    ...row,
    hierarchy: row.hierarchy?.membership ? row.hierarchy : nodes.get(row.id),
  }));
}

export const createTabs: typeof tabs = (promote, factory, sources) => {
  const publish = (input: TabInput): TabInput => {
    const all = input.context ?? input.entries;
    return {
      ...input,
      entries: fixtureEntries(input.entries, input.inbox.tasks, all),
      context: fixtureEntries(all, input.inbox.tasks),
      inbox: fixtureSnapshot(all, input.inbox, [input]),
    };
  };
  const model = tabs(
    promote,
    factory,
    sources && { ...sources, input: () => publish(sources.input()) },
  );
  return {
    ...model,
    update(input: TabInput) {
      model.update(publish(input));
    },
  };
};

/** The fake server publishes the wire contract consumed by real client models. */
export function fixtureSnapshot(
  entries: readonly (IndexMetadata & inbox.OperationAttention)[],
  value: InboxSnapshot,
  projections?: readonly Pick<
    TabInput,
    "directory" | "directories"
  >[],
): InboxSnapshot {
  const projection = projected(entries, value);
  const hierarchy = projectSessionHierarchy(entries, value.tasks);
  const discovered = new Map<
    string,
    { roster: ReturnType<typeof discoveredRoot>[]; members: EntityState[] }
  >();
  for (const entry of entries) {
    const node = hierarchy.get(entry.id),
      entity = projection.entities[entityKey("session", entry.id)];
    const root = discoveredRootID(node);
    if (!root || !node?.rootDirectory || !entity || entry.deleted) continue;
    const id = taskEntityID("discovered", node.rootDirectory);
    const group = discovered.get(id) ?? { roster: [], members: [] };
    if (root === entry.id) group.roster.push(discoveredRoot(entry));
    group.members.push(entity);
    discovered.set(id, group);
  }
  for (const [id, { roster, members }] of discovered) {
    const state = rollupStatus(...members.map((entity) => entity.state));
    const dependencies = members.reduce(
      (sum, entity) => sum + (entity.dependencies ?? 0),
      0,
    );
    projection.entities[entityKey("task", id)] =
      value.entities?.[entityKey("task", id)] ?? {
        kind: "task",
        id,
        state,
        previous: state,
        dependencies,
        discovered: { roots: roster.length, members: members.length, roster },
        counts: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      };
  }
  const directories = new Set([
    ...entries.map((e) => e.directory),
    ...value.tasks.map((t) => t.directory),
    ...Object.keys(value.summaries ?? {}),
  ]);
  for (
    const input of projections ??
      [...directories].map((directory) => ({
        directory,
        directories: value.summaries?.[directory]?.scopes,
      }))
  ) {
    const scopes = new Set(input.directories ?? [input.directory]);
    const nodes = projectSessionHierarchy(entries, value.tasks);
    const partition = publishedTaskGroups(
      entries,
      value.tasks.filter((task) => scopes.has(task.directory)),
      nodes,
    );
    for (const group of partition.groups) {
      const id = taskEntityID(group.kind, group.id);
      const members = group.members.map((id) =>
        projection.entities[entityKey("session", id)]
      ).filter(Boolean);
      const state = rollupStatus(...members.map((v) => v.state));
      projection.entities[entityKey("task", id)] =
        value.entities?.[entityKey("task", id)] ?? {
          kind: "task",
          id,
          state,
          previous: state,
          counts: members.reduce(
            (counts, v) => ({
              blocked: counts.blocked + v.counts.blocked,
              working: counts.working + v.counts.working,
              finished: counts.finished + v.counts.finished,
              unseen: counts.unseen + v.counts.unseen,
            }),
            { blocked: 0, working: 0, finished: 0, unseen: 0 },
          ),
        };
    }
  }
  return { ...value, ...projection };
}
export const taskBreadcrumbs: typeof crumbs = (
  task,
  entries,
  tasks,
  indexed,
  value = { seen: {}, finishes: {} },
  followParent,
  projection,
) =>
  crumbs(
    task,
    entries,
    tasks,
    indexed,
    projected(entries, value),
    followParent,
    projection ??
      projectSessionHierarchy(entries, [...tasks ?? [], {
        ...task,
        name: "",
        order: 0,
      }]),
  );
