// SPDX-License-Identifier: LGPL-3.0-only
import type { WorkspaceFact } from "@otk/contract";
import { refuse } from "./client.ts";

export function directoryPath(workspace: WorkspaceFact): string;
export function directoryPath(workspace?: WorkspaceFact): string | undefined;
export function directoryPath(workspace?: WorkspaceFact): string | undefined {
  if (!workspace) return;
  if (workspace.kind !== "directory" || !workspace.path) {
    refuse("params", "A directory workspace is required.");
  }
  return workspace.path;
}
