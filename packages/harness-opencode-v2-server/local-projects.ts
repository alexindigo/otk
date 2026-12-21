// SPDX-License-Identifier: LGPL-3.0-only
import type { NativeProjectFact, NativeProjectListResult } from "@otk/contract";
import type { V2Client } from "./client.ts";
import { V2NativeDb } from "./native-db.ts";
import {
  type NativeTranscriptSource,
  withNativeFile,
} from "./native-transcript-position.ts";
import type { ProjectSeedSource, V2ProjectSeeds } from "./project-seeds.ts";
import {
  observedProjectFacts,
  reportedProjects,
} from "./project-presentation.ts";

export type LocalProjectsResult = NativeProjectListResult & {
  observed: NativeProjectFact[];
};

/** Project scopes are native adapter facts, including zero versus unknown
 * population. No project or worktree inventory is read without demand. */
export async function readLocalProjects(
  owner: V2ProjectSeeds,
  client: V2Client,
  path: string,
  source: NativeTranscriptSource | undefined,
  lifetime: AbortSignal,
  batch: number,
  diagnostic: (error: unknown) => void,
  directory?: string,
  lane: "activity" | "background" = "background",
): Promise<LocalProjectsResult> {
  const signal = AbortSignal.any([client.signal, lifetime]);
  const reported = await client.read(
    (api) => api.project.list({ archived: true }, { signal }),
    signal,
    lane,
  );
  let identity: string | undefined;
  async function read<T>(
    select: (db: V2NativeDb) => T,
  ): Promise<T | undefined> {
    if (!source) return;
    return await withNativeFile(source, signal, function readFile(path) {
      let db: V2NativeDb;
      try {
        db = new V2NativeDb(path);
      } catch (error) {
        if (identity !== undefined) throw error;
        diagnostic(error);
        return;
      }
      try {
        if (identity === undefined) {
          if (!db.prove(reported)) return;
          identity = db.identity;
        } else if (identity !== db.identity) {
          throw new Error("Native project source changed");
        }
        const result = select(db);
        if (db.fileIdentity() !== identity) {
          throw new Error("Native project source changed");
        }
        return result;
      } finally {
        db.close();
      }
    }, function unavailable(error) {
      if (identity !== undefined) throw error;
      diagnostic(error);
      return undefined;
    }, "background");
  }
  const proven = await read(() => true);
  const readProven: ProjectSeedSource["read"] = proven
    ? async function query<T>(
      select: (db: Pick<V2NativeDb, "projects" | "worktrees">) => T,
    ): Promise<T> {
      const result = await read((db) => ({ value: select(db) }));
      if (!result) throw new Error("Native project source was retired");
      return result.value;
    }
    : undefined;
  const seeds = await owner.read(
    {
      client,
      reported,
      read: readProven,
      identity: `opencode-v2:${path}`,
      batch,
      check() {
        signal.throwIfAborted();
      },
      yieldTurn() {
        return new Promise((resolve) => setTimeout(resolve, 0));
      },
      diagnostic,
    },
    signal,
    directory,
  );
  return {
    ...reportedProjects(seeds),
    observed: observedProjectFacts(seeds),
  };
}
