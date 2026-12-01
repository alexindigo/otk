// SPDX-License-Identifier: LGPL-3.0-only
import { HarnessError } from "@otk/harness";
import {
  isImagePartID,
  type RpcParams,
  type TaskImageCursor,
} from "@otk/protocol";
import { readExecution } from "../requests/policies.ts";
import { sessionID } from "../ws/params.ts";
import type { RpcRegistry } from "../ws/registry.ts";
import { capability } from "./session-capability.ts";

export function registerTaskImages(rpc: RpcRegistry): void {
  rpc.register("images.list", {
    execution: readExecution((p) => ({ resource: JSON.stringify(p) })),
    params: (p): RpcParams<"images.list"> => {
      const { sessions, limit, source, filter } = p;
      if (
        !Array.isArray(sessions) || !sessions.length || sessions.length > 32 ||
        typeof limit !== "number" || !Number.isSafeInteger(limit) ||
        limit < 1 || limit > 24 ||
        (source !== "attached" && source !== "tool") ||
        (filter !== undefined &&
          (typeof filter !== "string" || filter.length > 255))
      ) {
        throw new HarnessError("params", "Invalid task image list parameters");
      }
      const seen = new Set<string>();
      return {
        source,
        filter,
        limit,
        sessions: sessions.map((row) => {
          if (!row || typeof row !== "object") {
            throw new HarnessError("params", "Invalid image session");
          }
          const id = sessionID(row, "id")!, before = row.before;
          if (
            seen.has(id) ||
            before !== undefined &&
              (!Array.isArray(before) || before.length !== 3 ||
                !Number.isSafeInteger(before[0]) ||
                typeof before[1] !== "string" || before[1].length > 256 ||
                typeof before[2] !== "string" || !isImagePartID(before[2]))
          ) {
            throw new HarnessError(
              "params",
              "Invalid image cursor or duplicate session",
            );
          }
          seen.add(id);
          return { id, before: before as TaskImageCursor | undefined };
        }),
      };
    },
    handler: (ctx, { sessions, ...rest }) =>
      Promise.all(sessions.map((session) => {
        const target = ctx.sessionTarget(session.id);
        if (!target.harness.capabilities.images) {
          return {
            id: session.id,
            count: 0,
            complete: true,
            items: [],
            unsupported: true as const,
          };
        }
        return capability(target, "images").list(
          { ...rest, ...session },
          ctx.execution?.signal,
        );
      })),
  });
}
