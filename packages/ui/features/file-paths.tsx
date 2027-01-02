// SPDX-License-Identifier: LGPL-3.0-only
import {
  canOpenLocalFileInNewTab,
  type CommandHub,
  fileAllowFolderItems,
  type FileFacts,
  folderCommand,
  type FolderScopeInfo,
  imageReason,
  localFileUrl,
  type PathMention,
  RequestFailure,
  type SidecarConnection,
  terminalBoxFor,
} from "@otk/client";
import {
  type EffectiveFileRenderer,
  type FileFactFound,
  type ImageRootGrantScope,
  OperationFailure,
  randomID,
} from "@otk/protocol";
import { copyText } from "../clipboard.ts";
import { solidState } from "../state/binding.ts";
import type { ThemeEngine } from "../theme/engine.ts";

export interface FileTarget {
  sidecarId: string;
  sessionID: string;
  directory?: string;
  mention: PathMention;
  fact: FileFactFound;
  image?: { url: string; facts: string; name: string };
}

export interface AllowFolderTarget {
  sidecarId: string;
  sessionID: string;
  path: string;
  scope: ImageRootGrantScope;
  programAvailable?: boolean;
}

export type FolderScopeContext = (
  sidecarId: string,
  sessionID: string,
  directory?: string,
) => FolderScopeInfo;

export function registerFileCommands(
  commands: CommandHub,
  connection: (id: string) => SidecarConnection,
  facts: (id: string) => FileFacts,
  scopeContext?: FolderScopeContext,
  previewPorts?: {
    renderer(
      sidecarId: string,
      path: string,
    ): EffectiveFileRenderer | undefined;
    theme: Pick<ThemeEngine, "snapshot" | "subscribe">;
  },
): () => void {
  const box = (target: FileTarget) =>
    terminalBoxFor(connection(target.sidecarId), target.sessionID, solidState);
  const open = commands.register({
    id: "file.open",
    title: "Open preview",
    description:
      "File - open its preview at the referenced line when available.",
    category: "Transcript",
    arguments: { type: "object" },
    context: { kind: "file", order: 10 },
    availability: (_context, target?: FileTarget) =>
      target?.fact && target.fact.preview !== "none" ? { available: true } : {
        available: false,
        hidden: true,
        reason: "This file cannot be previewed",
      },
    async run(_context, target: FileTarget) {
      if (target.image) {
        await commands.run("dialog.open", {
          id: "image",
          input: { ...target.image, path: target.fact.resolved, target },
        });
        return;
      }
      const { sidecarId, sessionID, mention } = target;
      const invalidate = () =>
        facts(sidecarId).invalidate(sessionID, mention.path);
      const preview = await connection(sidecarId).rpc.call("file.preview", {
        sessionID,
        path: mention.path,
      }).catch((cause: unknown) => {
        if (
          cause instanceof RequestFailure &&
          cause.failure.code === "file-unavailable"
        ) invalidate();
        throw cause;
      });
      if (preview.kind === "image") {
        await commands.run("dialog.open", {
          id: "image",
          input: {
            name: preview.name,
            url: `data:${preview.mime};base64,${preview.dataBase64}`,
            path: preview.resolved,
            target,
          },
        });
      } else if (preview.kind === "text") {
        await commands.run("dialog.open", {
          id: "file-preview",
          input: {
            preview,
            line: mention.line,
            target,
            renderer: () => previewPorts?.renderer(sidecarId, mention.path),
            theme: previewPorts?.theme,
            async onOpenFile(path: string, line?: PathMention["line"]) {
              const fact = await facts(sidecarId).resolve(sessionID, path);
              if (fact?.status !== "file" || fact.outside) {
                throw new OperationFailure(
                  "rejected",
                  "file-unavailable",
                  undefined,
                  {
                    actionLabel: "Open preview",
                    reason: fact?.status === "file" && fact.outside
                      ? "Outside allowed folders"
                      : fact?.status === "directory"
                      ? "This path is a directory"
                      : fact?.status === "absent"
                      ? "File not found"
                      : "File is unavailable",
                  },
                );
              }
              await commands.run("file.open", {
                ...target,
                fact,
                image: undefined,
                mention: {
                  ...mention,
                  path,
                  line,
                  hash: undefined,
                  search: undefined,
                },
              });
            },
            url: localFileUrl({
              api: connection(sidecarId).base,
              sessionID,
              path: mention.path,
              search: mention.search,
              hash: mention.hash,
              line: mention.line,
            }),
          },
        });
      } else if (preview.kind === "unavailable") {
        throw new RequestFailure({
          code: preview.reason,
          diagnosticID: randomID(),
          retry: "none",
          facts: {
            actionLabel: "Open preview",
            reason: imageReason({
              path: mention.path,
              status: "unavailable",
              reason: preview.reason,
            }),
          },
        });
      } else {
        invalidate();
        throw new OperationFailure("rejected", "file-unavailable", undefined, {
          actionLabel: "Open preview",
          reason: "OTK cannot preview this file.",
        });
      }
    },
  });
  const openTab = commands.register({
    id: "file.openTab",
    title: "Open in new tab",
    description: "File - open this file safely in a browser tab.",
    category: "Transcript",
    arguments: { type: "object" },
    context: { kind: "file", order: 15 },
    availability: (_context, target?: FileTarget) =>
      canOpenLocalFileInNewTab(target) ? { available: true } : {
        available: false,
        hidden: true,
        reason: target?.fact?.outside
          ? "Outside allowed folders"
          : "No file selected",
      },
    run(_context, target: FileTarget) {
      const url = localFileUrl({
        api: connection(target.sidecarId).base,
        sessionID: target.sessionID,
        path: target.mention.path,
        search: target.mention.search,
        hash: target.mention.hash,
        line: target.mention.line,
      });
      globalThis.open(url, "_blank", "noopener,noreferrer");
    },
  });
  const copy = commands.register({
    id: "file.copyPath",
    title: "Copy path",
    description: "File path - copy the full path to the clipboard.",
    category: "Transcript",
    arguments: { type: "object" },
    context: { kind: "file", order: 20 },
    enabled: (_context, target?: FileTarget) => !!target?.fact,
    run: (_context, target: FileTarget) =>
      copyText(target.fact.resolved, {
        actionLabel: "Copy path",
        target: "File path",
        recovery: "Select the path and press Ctrl+C (Cmd+C on macOS).",
      }),
  });
  const folder = commands.register({
    id: "file.openFolder",
    title: "Open folder in terminal",
    description: "File folder - open its containing directory in the terminal.",
    category: "Transcript",
    arguments: { type: "object" },
    context: { kind: "file", order: 30 },
    availability: (_context, target?: FileTarget) => {
      if (!target?.fact) {
        return { available: false, hidden: true, reason: "No file selected" };
      }
      const reason = box(target).unavailable;
      return reason ? { available: false, reason } : { available: true };
    },
    run: (_context, target: FileTarget) =>
      box(target).run(folderCommand(target.fact)),
  });
  const allowFolder = commands.register<AllowFolderTarget, void, FileTarget>({
    id: "file.allowFolder",
    title: "Allow folder",
    description:
      "File folder - allow previews and local files from this folder for the chosen scope.",
    category: "Transcript",
    arguments: { type: "object" },
    context: {
      kind: "file",
      order: 40,
      group: "allow-folder",
      showUnavailable: true,
      arguments: { type: "object" },
      items: (target) => fileAllowFolderItems(target, scopeContext),
    },
    availability: (_context, target?: AllowFolderTarget) => {
      if (!target?.sessionID || !target.path) {
        return { available: false, reason: "No blocked folder selected" };
      }
      if (target.scope === "program" && target.programAvailable === false) {
        return {
          available: false,
          reason: "This project is not in a program",
        };
      }
      return { available: true };
    },
    async run(_context, target: AllowFolderTarget) {
      await connection(target.sidecarId).rpc.call("file.roots.grant", {
        sessionID: target.sessionID,
        path: target.path,
        scope: target.scope,
      });
      facts(target.sidecarId).invalidateRoots();
    },
  });
  return () => {
    allowFolder();
    folder();
    copy();
    openTab();
    open();
  };
}
