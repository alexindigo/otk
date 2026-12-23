// SPDX-License-Identifier: LGPL-3.0-only
import { isAbsolute, relative, resolve } from "@std/path";
import type { CatalogSnapshots, Files } from "@otk/contract";
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import { ReadAdmission } from "./read-admission.ts";
import { DigestScheduler } from "./digest-scheduler.ts";
import type { DigestPolicy } from "./native-policies.ts";
import type {
  AgentOption,
  CatalogDemand,
  CatalogReadOptions,
  CatalogReadPort,
  CommandOption,
  DirectoryCatalog,
  DirectoryCatalogKinds,
  ModelCatalog,
  NativeCatalogReads,
} from "./catalog-facts.ts";
import { catalogKinds } from "./catalog-facts.ts";
import { DirectoryCatalogs } from "./directory-catalogs.ts";
import { errorTag, type V2Client } from "./client.ts";
import type { V2Event } from "./stream.ts";
import {
  catalogReaders,
  mergeCommands,
  modelCatalogLane,
} from "./catalog-readers.ts";

interface CatalogExecutorRun {
  scheduler: DigestScheduler;
  admission: ReadAdmission;
  owners: Map<string, Set<AbortController>>;
  pump?: Promise<void>;
  wake: boolean;
  stopped: boolean;
}

/** Admit native catalog reads in the adapter that owns the watch lifetime. */
export class CatalogExecutor implements CatalogReadPort {
  readonly reportsAdmission = true;
  #run?: CatalogExecutorRun;
  constructor(
    readonly client: () => V2Client,
    private readonly policy: DigestPolicy,
    private readonly concurrency: number,
    readonly files?: () => Files | undefined,
  ) {
    this.start();
  }
  start(): void {
    if (this.#run && !this.#run.stopped) return;
    const scheduler = new DigestScheduler(this.policy, {
      freeMemory: () => Deno.systemMemoryInfo().available,
      sleep: (ms, signal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          }, ms);
          const abort = () => {
            clearTimeout(timer);
            reject(signal.reason);
          };
          signal.addEventListener("abort", abort, { once: true });
          if (signal.aborted) abort();
        }),
      wake: () => this.#kick(run),
    });
    const run: CatalogExecutorRun = this.#run = {
      scheduler,
      admission: new ReadAdmission(undefined, this.concurrency),
      owners: new Map(),
      wake: false,
      stopped: false,
    };
  }
  #kick(run: CatalogExecutorRun): void {
    if (run.stopped) return;
    run.wake = true;
    if (run.pump) return;
    run.pump = Promise.resolve().then(async () => {
      do {
        run.wake = false;
        while (await run.scheduler.tick()) { /* bounded turn */ }
      } while (run.wake);
    }).finally(() => {
      run.pump = undefined;
      if (run.wake) this.#kick(run);
    });
  }
  async read<K extends keyof NativeCatalogReads>(
    kind: K,
    input: NativeCatalogReads[K]["input"],
    options: CatalogReadOptions,
  ): Promise<NativeCatalogReads[K]["result"]> {
    const run = this.#run;
    if (!run || run.stopped) {
      throw new DOMException("Catalog executor is stopped", "AbortError");
    }
    const { scheduler, admission } = run;
    const controller = new AbortController(),
      signal = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal;
    let owners = run.owners.get(options.owner);
    if (!owners) run.owners.set(options.owner, owners = new Set());
    owners.add(controller);
    scheduler.requested();
    try {
      return await scheduler.execute(
        async (signal, turn) => {
          const release = await turn.wait(
            admission.acquire(
              signal,
              options.priority === "user",
              () => scheduler.interruptIO(signal),
              kind === "catalog.models"
                ? modelCatalogLane
                : options.catalog
                ? "catalog"
                : "interactive",
            ),
            "io",
            (release) => release(),
          );
          let work: Promise<NativeCatalogReads[K]["result"]> | undefined;
          try {
            signal.throwIfAborted();
            options.onAdmitted?.();
            const reader =
              catalogReaders(this.client, undefined, this.files?.())[kind];
            work = reader(input, signal);
            return await turn.wait(work, "io");
          } finally {
            if (work) await turn.join(work.then(() => {}, () => {}));
            release();
          }
        },
        signal,
        options.priority === "user" ? "interactive" : options.priority,
        true,
      );
    } finally {
      owners.delete(controller);
      if (!owners.size && run.owners.get(options.owner) === owners) {
        run.owners.delete(options.owner);
      }
    }
  }
  release(owner: string): void {
    const run = this.#run;
    if (!run) return;
    const owners = run.owners.get(owner);
    run.owners.delete(owner);
    for (const controller of owners ?? []) controller.abort();
  }
  async stop(): Promise<void> {
    const run = this.#run;
    if (!run) return;
    run.stopped = true;
    for (const owners of run.owners.values()) {
      for (const controller of owners) controller.abort();
    }
    run.owners.clear();
    try {
      await run.scheduler.stop().finally(() => run.pump);
    } finally {
      if (this.#run === run) this.#run = undefined;
    }
  }
}
const invalidations: Record<string, readonly (keyof DirectoryCatalogKinds)[]> =
  {
    "agent.updated": ["agents"],
    "command.updated": ["commands"],
    "skill.updated": ["skills"],
    "model.updated": ["models"],
    "provider.updated": ["models"],
    "config.updated": [
      "config",
      "agents",
      "commands",
      "skills",
      "models",
      "resources",
      "resourceTemplates",
    ],
    "mcp.resources.changed": ["resources", "resourceTemplates"],
    "mcp.status.changed": ["resources", "resourceTemplates"],
    "filesystem.changed": ["files"],
    "project.updated": ["project"],
    "vcs.branch.updated": ["repository"],
  };
const NATIVE_FILE_FIND_LIMIT = 500;

export function mapNativeFoundFiles(
  dir: string,
  entries: readonly { path: string; type: string }[],
): { path: string; canonicalPath: string; directory: boolean }[] {
  const mapped: { path: string; canonicalPath: string; directory: boolean }[] =
    [];
  for (const entry of entries) {
    const raw = entry.path.replaceAll("\\", "/").replace(/\/+$/, "");
    if (!raw) continue;
    const absolute = resolve(dir, raw);
    const normalized = relative(dir, absolute).replaceAll("\\", "/");
    if (
      !normalized || normalized === ".." || normalized.startsWith("../") ||
      isAbsolute(normalized) || normalized.split("/").includes(".git")
    ) continue;
    mapped.push({
      path: normalized,
      canonicalPath: absolute,
      directory: entry.type === "directory",
    });
  }
  return mapped;
}

export function filterFileMatches(
  dir: string,
  query: string,
  values: readonly {
    path: string;
    canonicalPath: string;
    directory: boolean;
  }[],
): { path: string; directory: boolean }[] {
  const search = (isAbsolute(query) ? relative(dir, query) : query)
    .toLowerCase();
  const exact = query
    ? values.find((item) => item.canonicalPath === resolve(dir, query))
    : undefined;
  return [
    ...(exact ? [{ path: query, directory: exact.directory }] : []),
    ...values.filter((item) =>
      item !== exact && item.path.toLowerCase().includes(search)
    ).map(({ path, directory }) => ({ path, directory })),
  ];
}

export class V2Catalogs {
  readonly catalogs: DirectoryCatalogs;
  readonly agents: {
    listAgents(
      id: string,
      primary?: boolean,
      signal?: AbortSignal,
    ): Promise<AgentOption[]>;
  };
  readonly models: {
    listModels(id: string, signal?: AbortSignal): Promise<ModelCatalog>;
  };
  readonly files: {
    findFiles(
      id: string,
      query: string,
      signal?: AbortSignal,
    ): Promise<{ path: string; directory: boolean }[]>;
  };
  readonly standalone: CatalogExecutor;
  constructor(
    client: () => V2Client,
    readonly directory: (id: string, signal?: AbortSignal) => Promise<string>,
    policy: DigestPolicy,
    options: { pending: number; concurrency: number; requestms: number },
    diagnostic: (error: unknown) => void,
    snapshots?: () => CatalogSnapshots | undefined,
    files?: () => Files | undefined,
  ) {
    const source = this.standalone = new CatalogExecutor(
      client,
      policy,
      options.concurrency,
      files,
    );
    this.catalogs = new DirectoryCatalogs(source, {
      pending: options.pending,
      requestms: options.requestms,
      watchFiles: true,
      diagnostic,
      contributions: {
        project: (directory, signal, owner, intent, _, onAdmitted) =>
          source.read("catalog.project", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
        repository: (directory, signal, owner, intent, _, onAdmitted) =>
          source.read("catalog.repository", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
        config: (directory, signal, owner, intent, _, onAdmitted) =>
          source.read("catalog.config", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
        resourceTemplates: (directory, signal, owner, intent, _, onAdmitted) =>
          source.read("catalog.resourceTemplates", { directory }, {
            owner,
            signal,
            priority: intent === "warm" ? "background" : "user",
            catalog: true,
            onAdmitted,
          }),
      },
    });
    if (snapshots) {
      // OTK installs the instance namespace after constructing the adapter.
      this.catalogs.bindSnapshots({
        read: (directory, kind) => snapshots()?.read({ directory, kind }),
        save: (directory, kind, value) =>
          snapshots()?.save({ directory, kind, value }),
      });
    }
    this.agents = {
      listAgents: async (id, primary = false, signal) =>
        (await this.catalogs.get(await directory(id, signal), "agents", signal))
          .filter((agent) => primary ? agent.primary : agent.mention).map((
            { primary: _primary, mention: _mention, ...agent },
          ) => agent),
    };
    this.models = {
      listModels: async (id, signal) =>
        await this.catalogs.get(await directory(id, signal), "models", signal),
    };
    this.files = {
      findFiles: async (id, query, signal) => {
        const dir = await directory(id, signal);
        const cached = this.catalogs.peek(dir, "files");
        if (cached) return filterFileMatches(dir, query, cached);
        const nativeQuery = isAbsolute(query) ? relative(dir, query) : query;
        if (
          isAbsolute(query) &&
          (nativeQuery === ".." || nativeQuery.startsWith("../") ||
            isAbsolute(nativeQuery))
        ) return [];
        if (nativeQuery.trim().length > 0) {
          try {
            const found = await client().read(
              (api) =>
                api.file.find({
                  location: { directory: dir },
                  query: nativeQuery,
                  limit: NATIVE_FILE_FIND_LIMIT,
                }, { signal }),
              signal,
              "interactive",
            );
            return filterFileMatches(
              dir,
              query,
              mapNativeFoundFiles(dir, found.data),
            );
          } catch (cause) {
            signal?.throwIfAborted();
            if (
              !(cause instanceof OperationFailure &&
                [404, 405, 501].includes(cause.facts?.status ?? 0) &&
                !errorTag(cause))
            ) throw cause;
          }
        }
        const values = await this.catalogs.get(dir, "files", signal);
        return filterFileMatches(dir, query, values);
      },
    };
  }
  async listCommands(
    id: string,
    signal?: AbortSignal,
  ): Promise<CommandOption[]> {
    const directory = await this.directory(id, signal);
    const [commands, skills] = await Promise.all([
      this.catalogs.get(directory, "commands", signal),
      this.catalogs.get(directory, "skills", signal),
    ]);
    return mergeCommands(commands, skills);
  }
  async readAgentModels(
    directory: string,
    signal?: AbortSignal,
  ): Promise<{ agents: readonly AgentOption[]; catalog: ModelCatalog }> {
    const lease = this.catalogs.acquire(directory, false, "read");
    try {
      const [agents, catalog] = await Promise.all([
        lease.get("agents", signal),
        lease.get("models", signal),
      ]);
      return { agents, catalog };
    } finally {
      lease.release();
    }
  }
  watch(
    directory: string,
    listener: (value: DirectoryCatalog) => void,
    signal: AbortSignal,
    files?: true,
  ): Promise<DirectoryCatalog> {
    if (files) {
      return Promise.resolve(this.catalogs.retainFiles(directory, signal));
    }
    signal.throwIfAborted();
    const lease = this.catalogs.acquire(directory, true);
    const release = () => {
      unsubscribe();
      lease.release();
    };
    const unsubscribe = lease.subscribe(() => {
      if (!signal.aborted) listener(lease.snapshot());
    });
    signal.addEventListener("abort", release, { once: true });
    const value = lease.snapshot();
    queueMicrotask(() => {
      if (!signal.aborted) listener(lease.snapshot());
    });
    return Promise.resolve(value);
  }
  demand(
    directory: string,
    demand: Omit<CatalogDemand, "kinds"> & { kinds: readonly string[] },
    signal?: AbortSignal,
  ): Promise<void> {
    const kinds = catalogKinds(demand.kinds);
    return kinds.length
      ? this.catalogs.demand(directory, { ...demand, kinds }, signal)
      : Promise.resolve();
  }
  async refresh(
    directory: string,
    signal?: AbortSignal,
    kinds?: readonly string[],
  ): Promise<void> {
    signal?.throwIfAborted();
    const known = kinds && catalogKinds(kinds);
    if (known && !known.length) return;
    const lease = this.catalogs.acquire(directory, false, "read");
    try {
      await lease.refresh(signal, known);
      signal?.throwIfAborted();
    } finally {
      lease.release();
    }
  }
  event(event: V2Event): void {
    if (event.type === "location.shutdown") {
      this.catalogs.reset(event.location?.directory);
      return;
    }
    const kinds = invalidations[event.type];
    if (!kinds) return;
    if (event.type === "project.updated") {
      const id = event.data.id;
      this.catalogs.invalidateProject(
        typeof id === "string" ? id : undefined,
        event.location?.directory,
      );
    } else if (event.location?.directory) {
      this.catalogs.invalidate(event.location.directory, kinds);
    } else this.catalogs.invalidateAll(kinds);
  }
  reset(): void {
    this.catalogs.reset();
  }
  start(): void {
    this.standalone.start();
  }
  async stop(): Promise<void> {
    await this.catalogs.stop();
    await this.standalone.stop();
  }
}
