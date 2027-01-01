// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FileFactFound,
  type ImageRootGrantScope,
  isSessionID,
} from "@otk/protocol";
import { folderGrantDisplayPath } from "./file-paths.ts";

/** Use the owning connection's API base, including its sidecar path prefix. */
export function localFileUrl(target: {
  api: URL;
  sessionID: string;
  path: string;
}): string {
  const url = new URL("local-file", target.api);
  url.searchParams.set("session", target.sessionID);
  url.searchParams.set("path", target.path);
  return url.href;
}

/** Tab serving supports PDFs without an in-app preview, never outside-root files. */
export function canOpenLocalFileInNewTab(target?: {
  sessionID: string;
  fact?: FileFactFound;
}): boolean {
  return !!target && isSessionID(target.sessionID) &&
    target.fact?.status === "file" &&
    !target.fact.outside;
}

export interface FolderScopeInfo {
  readonly projectName?: string;
  readonly programName?: string;
}

export interface FolderGrantChoice {
  readonly scope: ImageRootGrantScope;
  readonly label: string;
  readonly tooltip: string;
  readonly programAvailable: boolean;
}

export function folderGrantChoices(options: {
  folder: string;
  projectName?: string;
  programName?: string;
  subject?: "files" | "images";
}): readonly FolderGrantChoice[] {
  const { folder, projectName, programName } = options;
  const subject = options.subject ?? "files";
  return [
    {
      scope: "session",
      label: "This session",
      tooltip: `Allow ${subject} from ${folder} in this session.`,
      programAvailable: true,
    },
    {
      scope: "project",
      label: "This project",
      tooltip: projectName
        ? `Allow ${subject} from ${folder} across ${projectName}.`
        : `Allow ${subject} from ${folder} across this project.`,
      programAvailable: true,
    },
    {
      scope: "program",
      label: "This program",
      tooltip: programName
        ? `Allow ${subject} from ${folder} across program ${programName}.`
        : "This project is not in a program.",
      programAvailable: programName !== undefined,
    },
    {
      scope: "all",
      label: "All sessions",
      tooltip:
        `Allow ${subject} from ${folder} across all projects and sessions.`,
      programAvailable: true,
    },
  ];
}

export interface AllowFolderMenuItem {
  readonly key: ImageRootGrantScope;
  readonly title: string;
  readonly tooltip: string;
  readonly args: {
    sidecarId: string;
    sessionID: string;
    path: string;
    scope: ImageRootGrantScope;
    programAvailable: boolean;
  };
}

/** Project scoped Allow folder menu choices for an outside-root file target. */
export function fileAllowFolderItems(
  target: {
    sidecarId: string;
    sessionID: string;
    directory?: string;
    mention: { path: string };
    fact: FileFactFound;
  } | undefined,
  scopeContext?: (
    sidecarId: string,
    sessionID: string,
    directory?: string,
  ) => FolderScopeInfo,
): AllowFolderMenuItem[] {
  if (
    !target || !isSessionID(target.sessionID) ||
    target.fact.status !== "file" || !target.fact.outside
  ) return [];
  const resolvedFolder = folderGrantDisplayPath(target.fact.resolved);
  if (!resolvedFolder) return [];
  const folder = target.mention.path.trim().startsWith("~/")
    ? folderGrantDisplayPath(target.mention.path) ?? resolvedFolder
    : resolvedFolder;
  const info = scopeContext?.(
    target.sidecarId,
    target.sessionID,
    target.directory,
  ) ?? {};
  return folderGrantChoices({ folder, ...info, subject: "files" }).map((
    choice,
  ) => ({
    key: choice.scope,
    title: `Allow folder: ${choice.label}`,
    tooltip: choice.tooltip,
    args: {
      sidecarId: target.sidecarId,
      sessionID: target.sessionID,
      path: target.mention.path,
      scope: choice.scope,
      programAvailable: choice.programAvailable,
    },
  }));
}
