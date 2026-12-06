// SPDX-License-Identifier: LGPL-3.0-only
import { basename, dirname, isAbsolute, join, resolve } from "@std/path";
import { readSshAliases, remoteKey } from "./remote-key.ts";
import type { ProjectIdentityFact, ProjectSeed } from "./types.ts";

type Repository = NonNullable<ProjectIdentityFact["repository"]>;
type GitDirectory = { common: string; linked: boolean };
export interface ProjectEvidenceRequest {
  directory: string;
  /** Supplementary roots for linked and already-removed checkouts only. */
  candidates?: readonly string[];
  /** A native claim can bound recovery of an absent, unrecorded nested scope. */
  canonical?: string;
}
export type ProjectEvidence = {
  directory: string;
  common?: string;
  /** Watch the directory itself, or its parent when the directory is absent. */
  directoryPresent?: boolean;
  /** Omitted: unknown; null: present directory with no Git marker. */
  repository?: Repository | null;
};
/**
 * Reads local Git evidence for native checkouts; never writes or prunes Git.
 * A present checkout's repository comes from its own `.git`. A removed one is
 * recovered from its repository's retained worktree registration, else from
 * the `<repo>.<name>` naming of exactly one discovered repository.
 */
export class CheckoutRepositories {
  #mainByCommon = new Map<string, string>();
  #registered = new Map<string, string>();
  #lookups = new Map<string, Promise<Repository | undefined>>();
  #remotes = new Map<string, Promise<Repository["remote"]>>();
  #commons = new Map<string, string>();
  #aliases?: Promise<ReadonlyMap<string, string>>;
  private constructor(readonly signal?: AbortSignal) {}
  static async discover(
    roots: readonly string[],
    signal?: AbortSignal,
  ): Promise<CheckoutRepositories> {
    const owner = new CheckoutRepositories(signal);
    const commons = new Set<string>();
    for (const root of new Set(roots)) {
      signal?.throwIfAborted();
      if (!isAbsolute(root)) continue;
      const git = await gitRepository(root);
      if (!git) continue;
      commons.add(git.common);
      if (!git.linked) owner.#mainByCommon.set(git.common, root);
    }
    for (const common of commons) {
      signal?.throwIfAborted();
      const root = await owner.#mainDirectory(common);
      if (!root) continue;
      owner.#mainByCommon.set(common, root);
      // Git keeps a registration after a manual directory removal, until pruning.
      try {
        for await (const row of Deno.readDir(join(common, "worktrees"))) {
          signal?.throwIfAborted();
          if (!row.isDirectory) continue;
          const file = join(common, "worktrees", row.name, "gitdir");
          const gitdir = await Deno.readTextFile(file).catch(() => undefined);
          if (!gitdir?.trim()) continue;
          owner.#registered.set(
            dirname(resolve(dirname(file), gitdir.trim())),
            root,
          );
        }
      } catch {
        // The registration inventory is supplementary; keep the facts read so far.
      }
    }
    return owner;
  }
  async #mainDirectory(common: string): Promise<string | undefined> {
    const known = this.#mainByCommon.get(common);
    if (known) return known;
    // The native inventory can name only linked worktrees. Recover an adjacent
    // main checkout only if its own marker proves it owns this Git directory.
    const candidate = dirname(common);
    const git = await gitRepository(candidate);
    if (git?.common === common && !git.linked) return candidate;
  }
  async #resolve(checkout: string): Promise<Repository | undefined> {
    const git = await gitRepository(checkout);
    if (git) {
      this.#commons.set(checkout, git.common);
      const root = git.linked
        ? await this.#mainDirectory(git.common)
        : checkout;
      // A linked checkout's marker alone cannot locate a separately stored main
      // checkout. In that case leave the native evidence intact.
      if (!root) return;
      let lookup = this.#remotes.get(root);
      if (!lookup) {
        this.#remotes.set(root, lookup = this.#readRemote(root, git.common));
      }
      const remote = await lookup;
      return {
        checkout,
        root,
        present: true,
        evidence: "git",
        ...(remote === undefined ? {} : { remote }),
      };
    }
    try {
      await Deno.stat(checkout);
      // An existing non-Git scope keeps its native contract.
      return;
    } catch (error) {
      // An inaccessible checkout is not evidence of removal.
      if (!(error instanceof Deno.errors.NotFound)) return;
    }
    const registered = this.#registered.get(checkout);
    if (registered) {
      return {
        checkout,
        root: registered,
        present: false,
        evidence: "worktree-metadata",
      };
    }
    const named = [...new Set(this.#mainByCommon.values())].filter((root) =>
      dirname(root) === dirname(checkout) &&
      basename(checkout).startsWith(basename(root) + ".") &&
      basename(checkout).length > basename(root).length + 1
    );
    // Ambiguous naming names no repository rather than the first prefix seen.
    return named.length === 1
      ? { checkout, root: named[0], present: false, evidence: "name" }
      : { checkout, root: null, present: false, evidence: "none" };
  }
  async #readRemote(
    root: string,
    common: string,
  ): Promise<Repository["remote"]> {
    const timeout = AbortSignal.timeout(5_000);
    const signal = this.signal
      ? AbortSignal.any([timeout, this.signal])
      : timeout;
    const git = async (...args: string[]) => {
      const result = await new Deno.Command("git", {
        args: ["-C", root, ...args],
        env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
        signal,
      }).output();
      // Git can report an unreadable config on stderr and still exit successfully.
      if (!result.success || result.stderr.length) return;
      return new TextDecoder().decode(result.stdout).trim();
    };
    try {
      // A missing config is valid, but an unreadable one isn't an empty config.
      try {
        (await Deno.open(join(common, "config"))).close();
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) return;
      }
      const names = await git("remote");
      if (names === undefined) return;
      const remotes = names ? names.split("\n") : [];
      const chosen = remotes.includes("origin")
        ? "origin"
        : remotes.length === 1
        ? remotes[0]
        : undefined;
      if (!chosen) return null;
      const url = await git("ls-remote", "--get-url", "--", chosen);
      if (url === undefined || url.includes("\n")) return;
      this.#aliases ??= Promise.resolve().then(() => {
        const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
        return home ? readSshAliases(home) : new Map();
      }).catch(() => new Map());
      const remote = remoteKey(url, root, await this.#aliases);
      return remote
        ? { key: remote.key, ...(remote.owner ? { owner: remote.owner } : {}) }
        : null;
    } catch {
      // No raw Git configuration or errors enter diagnostics or persisted facts.
      return;
    }
  }
  /** Probe an admitted directory even when no native project describes it. */
  async reconcileProjectEvidence(
    { directory, canonical }: ProjectEvidenceRequest,
    signal: AbortSignal,
  ): Promise<ProjectEvidence> {
    signal.throwIfAborted();
    if (!isAbsolute(directory)) return { directory };
    let repository = await this.#lookup(directory);
    if (canonical && repository?.evidence === "none") {
      repository = await this.#removedBoundary(directory, canonical, signal) ??
        repository;
    }
    signal.throwIfAborted();
    const common = this.#commons.get(directory);
    if (repository || common) {
      return {
        directory,
        repository,
        common,
        directoryPresent: repository?.present ?? true,
      };
    }
    try {
      if ((await Deno.stat(directory)).isDirectory) {
        // A dangling or unreadable marker is not proof of an ordinary folder.
        try {
          await Deno.lstat(join(directory, ".git"));
        } catch (error) {
          if (error instanceof Deno.errors.NotFound) {
            return { directory, repository: null, directoryPresent: true };
          }
        }
      }
    } catch {
      // Missing/unavailable directory after lookup: keep last known evidence.
    }
    return { directory, directoryPresent: true };
  }
  #lookup(checkout: string): Promise<Repository | undefined> {
    let lookup = this.#lookups.get(checkout);
    if (!lookup) {
      this.#lookups.set(checkout, lookup = this.#resolve(checkout));
    }
    return lookup;
  }
  /** A pruned native inventory can leave only a session's nested scope. */
  async #removedBoundary(
    scope: string,
    canonicalRoot: string,
    signal: AbortSignal,
  ): Promise<Repository | undefined> {
    let name: Repository | undefined;
    for (let dir = scope, parent = dirname(dir); parent !== dir;) {
      signal.throwIfAborted();
      const candidate = await this.#lookup(parent);
      // Stop at the first existing or inaccessible directory. An absent scope
      // inside a surviving checkout is not evidence that checkout was removed.
      if (!candidate || candidate.present) break;
      if (candidate.evidence === "worktree-metadata") return candidate;
      if (candidate.evidence === "name" && candidate.root === canonicalRoot) {
        name ??= candidate;
      }
      dir = parent;
      parent = dirname(dir);
    }
    return name;
  }
  /** Adds evidence to repository-affiliated facts; other facts are unchanged. */
  async seeds(
    rows: readonly ProjectSeed[],
    signal: AbortSignal,
  ): Promise<ProjectSeed[]> {
    const result: ProjectSeed[] = [];
    for (const row of rows) {
      signal.throwIfAborted();
      if (!row.identities) {
        result.push(row);
        continue;
      }
      const identities: ProjectIdentityFact[] = [];
      for (const fact of row.identities) {
        const checkout = fact.recordedRoot ?? row.directory;
        if (!fact.canonicalRoot || !isAbsolute(checkout)) {
          identities.push(fact);
          continue;
        }
        const { repository } = await this.reconcileProjectEvidence({
          directory: checkout,
          canonical: fact.recordedRoot == null ? fact.canonicalRoot : undefined,
        }, signal);
        identities.push(repository ? { ...fact, repository } : fact);
      }
      result.push({ ...row, identities });
    }
    signal.throwIfAborted();
    return result;
  }
}

/** One read on the digest worker; no harness or native connection required. */
export async function reconcileProjectEvidence(
  request: ProjectEvidenceRequest,
  signal: AbortSignal,
): Promise<ProjectEvidence> {
  const repositories = await CheckoutRepositories.discover(
    [request.directory, ...request.candidates ?? []],
    signal,
  );
  return await repositories.reconcileProjectEvidence(request, signal);
}

async function gitRepository(
  directory: string,
): Promise<GitDirectory | undefined> {
  const marker = join(directory, ".git");
  try {
    if ((await Deno.stat(marker)).isDirectory) {
      return { common: await Deno.realPath(marker), linked: false };
    }
    const text = (await Deno.readTextFile(marker)).trim();
    if (!text.startsWith("gitdir: ")) return;
    const gitdir = resolve(directory, text.slice(8));
    let common: string;
    try {
      common = (await Deno.readTextFile(join(gitdir, "commondir"))).trim();
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      // A submodule or a main checkout with --separate-git-dir has no commondir.
      return { common: await Deno.realPath(gitdir), linked: false };
    }
    if (common) {
      return {
        common: await Deno.realPath(resolve(gitdir, common)),
        linked: true,
      };
    }
  } catch {
    // Failure to read supplementary Git evidence must not block native inventory.
    return;
  }
}
