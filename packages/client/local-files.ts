// SPDX-License-Identifier: LGPL-3.0-only
import {
  type FileFactFound,
  type ImageRootGrantScope,
  isSessionID,
  LOCAL_FILE_QUERY_PARAM,
  LOCAL_FILE_ROUTE,
  normalizeLocalFileHash,
  normalizeLocalFileQuery,
} from "@otk/protocol";

/** Use the owning connection's API base, including its sidecar path prefix. */
export function localFileUrl(target: {
  api: URL;
  sessionID: string;
  path: string;
  search?: string;
  hash?: string;
  line?: { start: number; end: number };
}): string {
  const url = new URL(LOCAL_FILE_ROUTE, target.api);
  url.searchParams.set("session", target.sessionID);
  url.searchParams.set("path", target.path);
  const query = normalizeLocalFileQuery(target.search);
  if (query !== undefined) {
    url.searchParams.set(LOCAL_FILE_QUERY_PARAM, query);
  }
  const hash = normalizeLocalFileHash(target.hash);
  if (hash !== undefined) url.hash = hash;
  if (target.line) {
    url.hash = target.line.start === target.line.end
      ? `L${target.line.start}`
      : `L${target.line.start}-L${target.line.end}`;
  }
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

/** Format a server-approved grantFolder, normalizing ~/ segments before taking the parent. */
export function formatGrantFolderDisplay(
  grantFolder: string,
  mentionPath?: string,
): string {
  const cleanMention = mentionPath?.trim();
  if (cleanMention?.startsWith("~/")) {
    const resolvedStack: string[] = [];
    let escaped = false;
    for (const seg of cleanMention.slice(2).split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (!resolvedStack.length) {
          escaped = true;
          break;
        }
        resolvedStack.pop();
      } else {
        resolvedStack.push(seg);
      }
    }
    if (!escaped && resolvedStack.length > 0) {
      resolvedStack.pop();
      if (!resolvedStack.length) return "~";
      const suffix = "/" + resolvedStack.join("/");
      if (grantFolder.endsWith(suffix)) return "~" + suffix;
    }
  }
  return grantFolder;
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

export interface AllowFolderPlan {
  readonly folder: string;
  readonly choices: readonly {
    readonly scope: ImageRootGrantScope;
    readonly label: string;
    readonly menuTitle: string;
    readonly tooltip: string;
    readonly args: {
      sidecarId: string;
      sessionID: string;
      path: string;
      scope: ImageRootGrantScope;
      programAvailable: boolean;
    };
  }[];
}

/** Single client projection for server-owned grantFolder across PathLink and InlineImage. */
export function allowFolderPlan(input: {
  sidecarId: string;
  sessionID: string;
  path: string;
  grantFolder?: string;
  subject: "files" | "images";
  scopeInfo?: FolderScopeInfo;
}): AllowFolderPlan | undefined {
  if (!isSessionID(input.sessionID) || !input.grantFolder) return undefined;
  const folder = formatGrantFolderDisplay(input.grantFolder, input.path);
  return {
    folder,
    choices: folderGrantChoices({
      folder,
      ...input.scopeInfo,
      subject: input.subject,
    }).map((choice) => ({
      scope: choice.scope,
      label: choice.label,
      menuTitle: `Allow folder: ${choice.label}`,
      tooltip: choice.tooltip,
      args: {
        sidecarId: input.sidecarId,
        sessionID: input.sessionID,
        path: input.path,
        scope: choice.scope,
        programAvailable: choice.programAvailable,
      },
    })),
  };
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

/** Project scoped Allow folder menu choices strictly from server-owned grantFolder. */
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
    !target || target.fact.status !== "file" || !target.fact.outside ||
    !target.fact.grantFolder
  ) return [];
  const plan = allowFolderPlan({
    sidecarId: target.sidecarId,
    sessionID: target.sessionID,
    path: target.mention.path,
    grantFolder: target.fact.grantFolder,
    subject: "files",
    scopeInfo: scopeContext?.(
      target.sidecarId,
      target.sessionID,
      target.directory,
    ),
  });
  if (!plan) return [];
  return plan.choices.map((choice) => ({
    key: choice.scope,
    title: choice.menuTitle,
    tooltip: choice.tooltip,
    args: choice.args,
  }));
}
