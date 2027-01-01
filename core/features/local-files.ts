// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  IMAGE_ROOT_GRANT_SCOPES,
  type ImageRootGrantScope,
  MAX_STAT_PATHS,
  OperationFailure,
  type ServerFrame,
} from "@otk/protocol";
import {
  ALL_IMAGE_ROOTS_SCOPE_ID,
  type ImageRootGrantsStore,
} from "@otk/store";
import type { ImageRoots } from "../files/image-roots.ts";
import type { InlineImages } from "../files/inline-images.ts";
import type { LocalFiles } from "../files/local-files.ts";
import {
  localWrite,
  metadataReceipt,
  preparedLocalExecution,
  readExecution,
} from "../requests/policies.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcRegistry } from "../ws/registry.ts";

function pathBatch(p: Record<string, unknown>) {
  const { paths } = p;
  if (
    !Array.isArray(paths) || paths.length > MAX_STAT_PATHS ||
    paths.some((path) => typeof path !== "string")
  ) {
    throw new HarnessError(
      "params",
      "Expected a bounded list of local file paths",
    );
  }
  return { sessionID: sessionID(p)!, paths: paths as string[] };
}

const grantReceipt = metadataReceipt("file-root-granted", (value) => {
  const row = object(value);
  const scope = text(row, "scope")!;
  if (!IMAGE_ROOT_GRANT_SCOPES.includes(scope as ImageRootGrantScope)) {
    throw new TypeError("Invalid image root grant scope");
  }
  return {
    folder: text(row, "folder")!,
    scope: scope as ImageRootGrantScope,
    scopeID: text(row, "scopeID")!,
  };
});

export interface LocalFileGrantOptions {
  roots: Pick<ImageRoots, "enabled" | "canonicalProjectRoot">;
  grants: ImageRootGrantsStore;
  programFor?: (directory: string) => string | undefined;
}

export function registerLocalFiles(
  rpc: RpcRegistry,
  files: LocalFiles,
  images: InlineImages,
  grants?: LocalFileGrantOptions,
): FrameSource {
  const listeners = new Set<(frame: ServerFrame) => void>();
  const stop = grants?.grants.listen((change) => {
    for (const listener of listeners) {
      listener({
        t: "file.roots.changed",
        scope: change.scope,
        scopeID: change.scopeID,
        path: change.path,
      });
    }
  });
  rpc.register("file.stat", {
    params: pathBatch,
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    handler: async (ctx, p) =>
      files.stat(
        await ctx.sessionDirectory(p.sessionID),
        p.paths,
        ctx.execution?.signal,
        p.sessionID,
      ),
  });
  rpc.register("file.images", {
    params: pathBatch,
    execution: readExecution((p: { sessionID: string }) => ({
      sessionID: p.sessionID,
    })),
    async handler(ctx, p) {
      const signal = ctx.execution?.signal;
      const directories = await ctx.sessionDirectories([p.sessionID], signal);
      return await images.facts(
        directories[p.sessionID],
        p.paths,
        signal,
        p.sessionID,
      );
    },
  });
  rpc.register("file.preview", {
    params: (p) => ({ sessionID: sessionID(p)!, path: text(p, "path")! }),
    execution: readExecution((p: { sessionID: string; path: string }) => ({
      sessionID: p.sessionID,
      resource: p.path,
    })),
    handler: async (ctx, p) =>
      files.preview(
        await ctx.sessionDirectory(p.sessionID),
        p.path,
        ctx.execution?.signal,
        p.sessionID,
      ),
  });
  if (grants) {
    rpc.register("file.roots.grant", {
      params(p) {
        const scope = text(p, "scope")!;
        if (!IMAGE_ROOT_GRANT_SCOPES.includes(scope as ImageRootGrantScope)) {
          throw new HarnessError(
            "params",
            "Expected a valid image folder scope",
          );
        }
        return {
          sessionID: sessionID(p)!,
          path: text(p, "path")!,
          scope: scope as ImageRootGrantScope,
        };
      },
      execution: preparedLocalExecution(
        (p: { sessionID: string; path: string }) => ({
          sessionID: p.sessionID,
          resource: p.path,
        }),
        grantReceipt,
      ),
      async handler(ctx, p) {
        if (!grants.roots.enabled()) {
          throw new OperationFailure(
            "rejected",
            "images-disabled",
            undefined,
            {
              actionLabel: "Allow folder",
              reason: "Local images are disabled by server configuration.",
            },
          );
        }
        const directory = await ctx.sessionDirectory(p.sessionID);
        const folder = await files.resolveGrantFolder(
          directory,
          p.path,
          p.sessionID,
        );
        let scopeID: string | undefined;
        if (p.scope === "session") {
          scopeID = p.sessionID;
        } else if (p.scope === "project") {
          scopeID = grants.roots.canonicalProjectRoot(directory);
          if (!scopeID) {
            throw new OperationFailure(
              "rejected",
              "project-unavailable",
              undefined,
              {
                actionLabel: "Allow folder",
                reason: "This session does not have a project folder.",
              },
            );
          }
        } else if (p.scope === "program") {
          scopeID = grants.programFor?.(directory);
          if (!scopeID) {
            throw new OperationFailure(
              "rejected",
              "program-unavailable",
              undefined,
              {
                actionLabel: "Allow folder",
                reason: "This project is not in a program.",
              },
            );
          }
        } else {
          scopeID = ALL_IMAGE_ROOTS_SCOPE_ID;
        }
        return localWrite(ctx, (tx) => {
          grants.grants.grant(p.scope, scopeID, folder, tx);
          return { folder, scope: p.scope, scopeID };
        }, grantReceipt);
      },
    });
  }
  return {
    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      stop?.();
      listeners.clear();
    },
  };
}
