// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ToolDetailOwner, ToolDetailState } from "@otk/client";

/** Retain and observe one collapsed tool detail owner while expanded. */
export function useToolDetailOwner(
  owner: () => ToolDetailOwner | undefined,
  active: () => boolean,
): () => ToolDetailState | undefined {
  const [revision, setRevision] = createSignal(0);
  createEffect(() => [active(), owner()] as const, ([expanded, current]) => {
    if (!expanded || !current) return;
    const off = current.subscribe(() => setRevision((v) => v + 1));
    const release = current.retain();
    onCleanup(() => {
      off();
      release();
    });
  });
  return () => {
    revision();
    return owner()?.state;
  };
}

/** Retain and observe multiple collapsed tool detail owners while expanded. */
export function useToolDetailOwners(
  owners: () => readonly ToolDetailOwner[],
  active: () => boolean,
): () => readonly ToolDetailState[] {
  const [revision, setRevision] = createSignal(0);
  createEffect(() => [active(), owners()] as const, ([expanded, list]) => {
    if (!expanded || !list.length) return;
    const cleanups = list.map((current) => {
      const off = current.subscribe(() => setRevision((v) => v + 1));
      const release = current.retain();
      return () => {
        off();
        release();
      };
    });
    onCleanup(() => {
      for (const cleanup of cleanups) cleanup();
    });
  });
  return () => {
    revision();
    return owners().map((current) => current.state);
  };
}

/** Select collapsed tool detail owners whose observed reactive state failed. */
export function failedToolDetailOwners(
  owners: readonly ToolDetailOwner[],
  states: readonly ToolDetailState[],
): ToolDetailOwner[] {
  return owners.filter((_, index) => states[index]?.state === "failed");
}
