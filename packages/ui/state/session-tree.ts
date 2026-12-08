// SPDX-License-Identifier: LGPL-3.0-only
import {
  type DisclosureState,
  reconcileKeyed,
  type SessionListRow,
  type SessionTreeItem,
  sessionTreeView,
} from "@otk/client";
import type { SessionTreeTarget } from "@otk/protocol";
import { createEffect, createMemo, untrack } from "solid-js";
import { solidState } from "./binding.ts";

type BoundRow = SessionTreeItem & { disclosure?: DisclosureState };

export function bindSessionTree(input: {
  rows(): readonly SessionListRow[];
  project(): { sidecarId: string; directory: string } | undefined;
  bind(target: SessionTreeTarget): DisclosureState;
}) {
  const publication = createMemo((previous?: BoundRow[]) => {
    const bindings = new Map<string, DisclosureState>();
    const prior = new Map(previous?.map((item) => [item.key, item]));
    const project = input.project();
    const rows = project
      ? sessionTreeView(input.rows(), project, (item) => {
        const old = prior.get(item.key);
        const binding = old?.target.sidecarId === item.target.sidecarId &&
            old.target.kind === item.target.kind &&
            old.target.id === item.target.id
          ? old.disclosure ?? input.bind(item.target)
          : input.bind(item.target);
        bindings.set(item.key, binding);
        return binding.open();
      })
      : [];
    return reconcileKeyed(
      previous,
      rows.map((item) => ({
        ...item,
        disclosure: bindings.get(item.key),
      })),
      (item) => item.key,
    );
  });
  let previous = untrack(publication);
  let keys = previous.map((row) => row.key);
  const keyed = solidState({
    keys,
    rows: Object.fromEntries(previous.map((row) => [row.key, row])) as Record<
      string,
      BoundRow | undefined
    >,
  });
  createEffect(publication, (rows) => {
    if (rows === previous) return;
    const next = new Map(rows.map((row) => [row.key, row]));
    const old = new Map(previous.map((row) => [row.key, row]));
    const nextKeys = reconcileKeyed(
      keys,
      rows.map((row) => row.key),
      (key) => key,
    );
    previous = rows;
    keyed.update((draft) => {
      for (const key of old.keys()) {
        if (!next.has(key)) delete draft.rows[key];
      }
      for (const [key, row] of next) {
        if (old.get(key) !== row) draft.rows[key] = row;
      }
      if (nextKeys !== keys) draft.keys = nextKeys;
    });
    keys = nextKeys;
  });
  return {
    row: (key: string) => keyed.state.rows[key],
    keys: () => keyed.state.keys,
  };
}
