// SPDX-License-Identifier: LGPL-3.0-only
import type {
  InboxSnapshot,
  IndexMetadata,
  SessionHierarchyNode,
  TaskRecord,
} from "@otk/protocol";
import { entityKey, sessionAncestors, taskEntityID } from "@otk/protocol";
import type { InboxStatus, OperationAttention } from "./inbox.ts";
import {
  createEntityStateStore,
  entityLamp,
  type EntityStateStore,
} from "./entity-state.ts";
import { publishedTaskGroups, type TabGroup } from "./tab-groups.ts";
export interface TaskCrumb {
  id: string;
  kind: "member" | "ancestor" | "helper";
  helper: boolean;
  depth: number;
  /** Compatibility flag for navigable orientation links, including local parents. */
  external?: boolean;
}
export interface TrailCrumb extends TaskCrumb {
  status: InboxStatus;
  dependencies?: number;
  unsentDrafts?: number;
  run?: { startedAt: number; endedAt?: number };
}
export interface TrailModel {
  crumbs: TrailCrumb[];
  path: TrailCrumb[];
  task?: string;
}
/** D67: crumbs describe ancestry, not task membership. */
export function createTrail() {
  type Entry = IndexMetadata & OperationAttention;
  type Link = Pick<Entry, "parentID" | "directory">;
  let source: ReadonlyMap<string, Entry> | undefined;
  let selected: string | undefined;
  let links = new Map<string, Link | undefined>();
  let ids: string[] = [];
  let published: TrailModel = { path: [], crumbs: [] };
  let previousOwners: ReadonlyMap<string, TabGroup> | undefined;
  let replica: EntityStateStore | undefined, revision = -1, stale = false;

  return (
    owners: ReadonlyMap<string, TabGroup>,
    entries: ReadonlyMap<string, Entry>,
    entities: EntityStateStore,
    current: string | undefined,
  ): TrailModel => {
    const nextRevision = entities.revision, nextStale = entities.isStale;
    if (
      current === selected && source === entries && previousOwners === owners &&
      replica === entities && revision === nextRevision && stale === nextStale
    ) return published;
    // Retain the terminal missing link too: its arrival can extend the trail.
    // A metadata replacement only checks those borrowed links, not the chain.
    if (
      current !== selected || source !== entries &&
        [...links].some(([id, before]) => {
          const row = entries.get(id);
          return !!before !== !!row || before?.parentID !== row?.parentID ||
            before?.directory !== row?.directory;
        })
    ) {
      links = new Map();
      const lookup = (id: string) => {
        const row = entries.get(id);
        const link = row &&
          { parentID: row.parentID, directory: row.directory };
        links.set(id, link);
        return link;
      };
      ids = current
        ? [...sessionAncestors(current, lookup).toReversed(), current].filter(
          (id) => links.get(id) !== undefined,
        )
        : [];
    }
    selected = current;
    source = entries;
    previousOwners = owners;
    replica = entities;
    revision = nextRevision;
    stale = nextStale;

    const group = current ? owners.get(current) : undefined;
    const task = group && entityKey("task", taskEntityID(group.kind, group.id));
    const directory = current ? links.get(current)?.directory : undefined;
    const before = published.path;
    let changed = before.length !== ids.length;
    const path = ids.map((id, depth): TrailCrumb => {
      const link = links.get(id)!;
      const external = !group || owners.get(id) !== group ||
        link.directory !== directory;
      const helper = !!link.parentID;
      const verdict = stale
        ? undefined
        : entities.get(entityKey("session", id));
      const status = entityLamp(verdict).state;
      const dependencies = verdict?.dependencies;
      const unsentDrafts = verdict?.unsentDrafts;
      const previous = before[depth];
      if (
        previous?.id === id && previous.helper === helper &&
        !!previous.external === external && previous.status === status &&
        previous.dependencies === dependencies &&
        previous.unsentDrafts === unsentDrafts
      ) return previous;
      changed = true;
      return {
        id,
        kind: external ? "ancestor" : "member",
        helper,
        depth,
        status,
        ...(dependencies === undefined ? {} : { dependencies }),
        ...(unsentDrafts === undefined ? {} : { unsentDrafts }),
        ...(external ? { external: true } : {}),
      };
    });
    if (changed) published = { path, crumbs: path, task };
    else if (published.task !== task) published = { ...published, task };
    return published;
  };
}

/** Standalone task trail uses the same published root proof as tabs. */
export function taskBreadcrumbs(
  task: Pick<TaskRecord, "id" | "directory" | "sessions">,
  entries: readonly (IndexMetadata & OperationAttention)[],
  tasks: readonly TaskRecord[] = [],
  _indexed?: ReadonlyMap<
    string,
    readonly (IndexMetadata & OperationAttention)[]
  >,
  inbox: Pick<InboxSnapshot, "seen" | "finishes" | "entities"> = {
    seen: {},
    finishes: {},
  },
  _followParent = false,
  projection?: ReadonlyMap<string, SessionHierarchyNode>,
): TrailCrumb[] {
  const saved = tasks.some((candidate) => candidate.id === task.id)
    ? tasks
    : [{ ...task, name: "", order: 0 }, ...tasks];
  const groups = publishedTaskGroups(entries, saved, projection);
  const group = groups.groups.find((group) =>
    group.kind === "task" && group.id === task.id
  );
  if (!group) return [];
  const entities = createEntityStateStore({ read: () => inbox.entities });
  const trail = createTrail()(
    groups.owners,
    new Map(entries.map((entry) => [entry.id, entry])),
    entities,
    group.roots[0],
  );
  entities.stop();
  return trail.crumbs;
}
