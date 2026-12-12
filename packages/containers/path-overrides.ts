// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ContainerPathEdit,
  type ContainerPathField,
  containerPathFields,
  type ContainerPaths,
  type EffectiveContainerPath,
} from "@otk/protocol";

type PathKey = (value: string) => string;
const identity: PathKey = (value) => value;

export type PathOverride = Readonly<
  { field: ContainerPathField; path: string; op: "add" | "remove" }
>;

function pathKey(
  field: ContainerPathField,
  value: string,
  normalize: PathKey,
): string {
  return JSON.stringify([field, normalize(value)]);
}

export function mergePathOverrides(
  previous: readonly PathOverride[],
  defaults: readonly PathOverride[],
  normalize: PathKey = identity,
): PathOverride[] {
  return [
    ...new Map(
      [...previous, ...defaults].map((
        path,
      ) => [pathKey(path.field, path.path, normalize), path]),
    ).values(),
  ];
}

export function editPathOverrides(
  existing: readonly PathOverride[],
  edit: ContainerPathEdit,
  normalize: PathKey = identity,
): PathOverride[] {
  const { field } = edit;
  const paths = new Map(
    existing.map((item) => [pathKey(item.field, item.path, normalize), item]),
  );
  const seen = new Set<string>();
  for (const op of ["add", "remove"] as const) {
    for (const path of edit[op] ?? []) {
      const key = pathKey(field, path, normalize);
      if (seen.has(key)) throw new Error(`Duplicate bind path: ${path}`);
      seen.add(key);
      const entry = paths.get(key);
      if (entry && entry.op !== op) paths.delete(key);
      else if (!entry) paths.set(key, { field, path, op });
    }
  }
  return [...paths.values()];
}

export function effectiveContainerPaths(
  template: ContainerPaths,
  overrides: readonly PathOverride[],
  normalize: PathKey = identity,
): EffectiveContainerPath[] {
  const rows: EffectiveContainerPath[] = [];
  for (const field of containerPathFields) {
    const entries = new Map(
      overrides.filter((item) => item.field === field).map((
        item,
      ) => [normalize(item.path), item]),
    );
    const known = new Set<string>();
    for (const path of template[field]) {
      const key = normalize(path);
      known.add(key);
      const op = entries.get(key)?.op;
      rows.push({
        field,
        path,
        source: "template",
        ...(op === "remove" ? { removedFromTemplate: true } : {}),
        ...(op === "add" ? { redundant: "already-in-template" } : {}),
      });
    }
    for (const [key, { path, op }] of entries) {
      if (known.has(key)) continue;
      rows.push(
        op === "add" ? { field, path, source: "instance-add" } : {
          field,
          path,
          source: "template",
          removedFromTemplate: true,
          redundant: "not-in-template",
        },
      );
    }
  }
  return rows;
}

export function applyPathOverrides<T extends ContainerPaths>(
  template: T,
  overrides: readonly PathOverride[],
  normalize: PathKey = identity,
): T {
  const next = { mounts: [], shared: [], readonly: [] } as Record<
    ContainerPathField,
    string[]
  >;
  const occupied = new Set<string>();
  for (const row of effectiveContainerPaths(template, overrides, normalize)) {
    if (row.removedFromTemplate) continue;
    const key = normalize(row.path);
    if (occupied.has(key)) throw new Error(`Duplicate bind path: ${row.path}`);
    occupied.add(key);
    next[row.field].push(row.path);
  }
  if (!next.mounts.length) throw new Error("Keep at least one read-write path");
  return { ...template, ...next };
}
