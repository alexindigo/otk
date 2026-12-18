// SPDX-License-Identifier: LGPL-3.0-only
import type { OpenCodeClient, V2Client } from "./client.ts";
import type { V2NativeDb } from "./native-db.ts";
import {
  nativeProjectMetadata,
  projectPresentation,
} from "./project-presentation.ts";
import {
  type NativeProjectTopology,
  V2ProjectTopology,
} from "./project-topology.ts";

type ProjectSeed = Omit<
  ReturnType<V2NativeDb["projects"]>[number],
  "owners" | "projectID"
>;
type NativeInventory = Awaited<ReturnType<OpenCodeClient["project"]["list"]>>;
type NativeDatabase = Pick<V2NativeDb, "projects" | "worktrees">;

export interface ProjectSeedSource {
  client: V2Client;
  reported: NativeInventory;
  /** A proven database. Omission means populations are unknown. */
  read?<T>(select: (db: NativeDatabase) => T): T | Promise<T>;
  identity: string;
  batch: number;
  check(): void;
  yieldTurn(): Promise<void>;
  diagnostic(error: unknown): void;
}

/** Remember exact directories so later authoritatively empty scopes are
 * retained. Use the same native inventory for full and scoped reads. */
export class V2ProjectSeeds {
  readonly #directories = new Set<string>();

  async read(
    source: ProjectSeedSource,
    signal: AbortSignal,
    directory?: string,
    publish?: (rows: ProjectSeed[]) => Promise<void>,
  ): Promise<ProjectSeed[]> {
    const { client, reported, read, identity, batch, check, yieldTurn } =
      source;
    const inventory: (NativeInventory[number] & NativeProjectTopology)[] = [];
    for (const project of reported) {
      check();
      try {
        let worktrees = await read?.((db) =>
          db.worktrees(project.id, "", batch)
        );
        if (worktrees) {
          let page = worktrees;
          while (page.length === batch) {
            await yieldTurn();
            check();
            const after = page.at(-1)!.directory;
            page = (await read!((db) =>
              db.worktrees(project.id, after, batch)
            ))!;
            worktrees.push(...page);
          }
        } else {
          worktrees = await client.read(
            (api) => api.worktree.list({ projectID: project.id }, { signal }),
            signal,
            "background",
          );
        }
        inventory.push({ ...project, worktrees });
      } catch (error) {
        check();
        source.diagnostic(error);
        inventory.push({ ...project });
      }
      await yieldTurn();
    }
    const topology = new V2ProjectTopology(inventory);
    const roots = new Set(topology.roots()), result: ProjectSeed[] = [];
    const topologyKnown = inventory.every((row) => row.worktrees !== undefined);
    const projects = new Map(inventory.map((project) => [project.id, project]));
    const observedByDirectory = new Map<string, Map<string, string>>();
    const observedByID = new Map<string, string>();
    for (const project of inventory) {
      const native = nativeProjectMetadata({ ...project });
      if (!native) continue;
      observedByID.set(project.id, native.topology);
      const dirs = new Set<string>([project.canonical]);
      for (const worktree of project.worktrees ?? []) {
        dirs.add(worktree.directory);
      }
      const sandboxes = Reflect.get(project, "sandboxes");
      if (Array.isArray(sandboxes)) {
        for (const sandbox of sandboxes) {
          if (typeof sandbox === "string" && sandbox) dirs.add(sandbox);
        }
      }
      for (const dir of dirs) {
        let entry = observedByDirectory.get(dir);
        if (!entry) observedByDirectory.set(dir, entry = new Map());
        entry.set(project.id, native.topology);
      }
    }

    async function append(rows: ProjectSeed[], remembered: Set<string>) {
      check();
      const seeds = rows.map(function attachPresentation(row): ProjectSeed {
        const owners = new Set(row.identities?.map(({ repoID }) => repoID));
        const observed = new Map<string, string>(
          observedByDirectory.get(row.directory),
        );
        for (const id of owners) {
          const fingerprint = observedByID.get(id);
          if (fingerprint !== undefined) observed.set(id, fingerprint);
        }
        const observedProjects = observed.size
          ? [...observed].map(([id, topology]) => ({ id, topology }))
          : undefined;
        const owner = owners.size === 1
          ? projects.get(owners.values().next().value!)
          : undefined;
        if (!owner) {
          return observedProjects ? { ...row, observedProjects } : row;
        }
        const { id, name, color } = projectPresentation(owner);
        const native = nativeProjectMetadata({ ...owner });
        return {
          ...row,
          ...(observedProjects ? { observedProjects } : {}),
          presentation: { id, name, color },
          ...(native && {
            nativeProject: {
              updated: native.updated,
              topology: native.topology,
            },
          }),
        };
      });
      for (const seed of seeds) remembered.add(seed.directory);
      result.push(...seeds);
      await publish?.(seeds);
      await yieldTurn();
    }

    if (read) {
      let after = "";
      for (;;) {
        check();
        const rows = await read((db) => db.projects(after, batch, directory));
        if (!rows.length) break;
        await append(
          rows.map(function population({ projectID, owners, ...row }) {
            return {
              ...row,
              identities: owners.flatMap((owner) =>
                topology.facts(
                  row.directory,
                  owner.projectID,
                  identity,
                  owner.path,
                )
              ),
              topology: topology.resolve(row.directory, projectID),
            };
          }),
          this.#directories,
        );
        after = rows.at(-1)!.directory;
      }
    }

    const populated = new Set(result.map((row) => row.directory));
    const scopes = directory === undefined
      ? new Set([...roots, ...this.#directories])
      : new Set([directory]);
    const empty = [...scopes].filter((scope) => !populated.has(scope)).map(
      function remaining(scope): ProjectSeed {
        return {
          directory: scope,
          identities: inventory.flatMap((project) =>
            project.canonical === scope ||
              project.worktrees?.some((row) => row.directory === scope)
              ? topology.facts(scope, project.id, identity, "")
              : []
          ),
          topology: topologyKnown && (read || roots.has(scope))
            ? topology.root(scope)
            : undefined,
          ...(read && { hasSessions: false }),
          sessionCount: read ? 0 : null,
          lastActivity: null,
          authority: read ? "current" : "unknown",
        };
      },
    );
    for (let at = 0; at < empty.length; at += batch) {
      await append(empty.slice(at, at + batch), this.#directories);
    }
    check();
    return result;
  }
}
