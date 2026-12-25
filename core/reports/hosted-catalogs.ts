// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
import { preserveFailure } from "@otk/protocol";
import type * as Legacy from "@otk/protocol";
import {
  commandOption,
  directoryWorkspace,
  omitUndefined,
} from "./capability-data.ts";
import { requestFactToOp } from "./bridge.ts";
import type { HostedRevisions } from "./hosted-reads.ts";

interface CatalogHost {
  signal(): AbortSignal;
  generation(): string;
  revisions(): HostedRevisions;
  call(signal: AbortSignal): Contract.Call;
  result<T>(result: Promise<T>): Promise<T>;
  observe(listener: () => void): () => void;
  failed(error: unknown): void;
  models(result: Contract.SessionModelsResult): Legacy.ModelCatalog;
}

export function catalogAgentColor(
  color?: string,
): Legacy.AgentColor | undefined {
  return color === "accent" || color === "secondary" || color?.startsWith("#")
    ? color as Legacy.AgentColor
    : undefined;
}

function catalogAgent(fact: Contract.DirectoryAgentFact): Legacy.CatalogAgent {
  return omitUndefined({
    id: fact.id,
    name: fact.name ?? fact.id,
    description: fact.description,
    color: catalogAgentColor(fact.color),
    model: fact.model &&
      { provider: fact.model.provider ?? "", model: fact.model.model },
    primary: fact.primary,
    mention: fact.mention,
    variant: fact.variant,
  });
}

type ConfigFact = NonNullable<
  NonNullable<Contract.DirectoryCatalogValues["config"]>["value"]
>[number];

function catalogConfig(fact: ConfigFact): Legacy.CatalogConfig[] {
  if (fact.type !== "directory" && fact.type !== "document") return [];
  return [omitUndefined({
    ...fact,
    type: fact.type === "directory" ? "directory" : "document",
    model: fact.model &&
      { provider: fact.model.provider ?? "", model: fact.model.model },
  })];
}

function catalogQuestion(fact: Contract.RequestFact): Legacy.QuestionRequest[] {
  const session = fact.ownerSessionID;
  if (!session) return [];
  const operation = requestFactToOp(session, fact, 0);
  return operation?.op === "question.upsert" ? [operation.request] : [];
}

function catalogEntry<Fact, Value>(
  fact: Contract.DirectoryCatalogEntry<Fact> | undefined,
  convert: (value: Fact) => Value,
): Omit<Legacy.CatalogValue<Value>, "revision"> | undefined {
  if (!fact || fact.state === "unsupported") return undefined;
  const failure = fact.failure;
  if (fact.state === "ready" && fact.value !== undefined) {
    return { state: "ready", value: convert(fact.value) };
  }
  if (fact.state === "refreshing") {
    return omitUndefined({
      state: "digesting",
      transferState: "refreshing",
      value: fact.value === undefined ? undefined : convert(fact.value),
    });
  }
  return omitUndefined({
    state: "unavailable",
    failure,
    value: fact.value === undefined ? undefined : convert(fact.value),
  });
}

function copyCatalogValue<T>(value: T): T {
  return omitUndefined(value);
}

function catalogResult(
  directory: string,
  files: true | undefined,
  result: Contract.DirectoryCatalogWatchResult,
  host: CatalogHost,
): Legacy.DirectoryCatalog {
  const style = result.paths.style;
  if (style !== "posix" && style !== "win32") {
    throw new HarnessError("unsupported", "Unknown catalog path style");
  }
  const { values } = result;
  const projected = omitUndefined({
    agents: catalogEntry(values.agents, function agents(items) {
      return items.map(catalogAgent);
    }),
    commands: catalogEntry(values.commands, function commands(items) {
      return items.map(commandOption);
    }),
    skills: catalogEntry(values.skills, copyCatalogValue),
    models: catalogEntry(values.models, host.models),
    resources: catalogEntry(values.resources, copyCatalogValue),
    resourceTemplates: catalogEntry(values.resourceTemplates, copyCatalogValue),
    files: catalogEntry(values.files, copyCatalogValue),
    questions: catalogEntry(values.questions, function questions(items) {
      return items.flatMap(catalogQuestion);
    }),
    config: catalogEntry(values.config, function config(items) {
      return items.flatMap(catalogConfig);
    }),
    project: catalogEntry(values.project, copyCatalogValue),
    repository: catalogEntry(values.repository, copyCatalogValue),
  });
  const revisions = host.revisions();
  const entries: Legacy.CatalogValues = {};
  for (const [kind, value] of Object.entries(projected)) {
    const revision = revisions.observe(
      JSON.stringify([directory, !!files, kind]),
      value,
    );
    Object.assign(entries, { [kind]: { ...value, revision } });
  }
  const paths = style === "posix"
    ? { style: "posix" as const, separator: "/" as const }
    : { style: "win32" as const, separator: "\\" as const };
  return {
    directory,
    generation: host.generation(),
    revision: revisions.observe(JSON.stringify([directory, !!files]), {
      entries,
      paths,
    }),
    paths,
    values: entries,
  };
}

interface LiveCatalogWatch {
  directory: string;
  offer(value: Legacy.DirectoryCatalog): void;
}
/** Live directory watches of one native lifetime, which its revisions name. */
const liveWatches = new WeakMap<HostedRevisions, Set<LiveCatalogWatch>>();

function liveCatalogWatches(host: CatalogHost): Set<LiveCatalogWatch> {
  const revisions = host.revisions();
  let watches = liveWatches.get(revisions);
  if (!watches) liveWatches.set(revisions, watches = new Set());
  return watches;
}

const HOSTED_CATALOG_PULL_RETRY_DELAYS_MS = [50, 150, 300] as const;

export type HostedCatalogPullRetryDecision = "retry" | "exhausted" | "aborted";

/** Decide whether a failed hosted catalog pull should retry, propagate exhaustion, or stop on abort. */
export function decideHostedCatalogPullRetry(
  attempt: number,
  maxRetries: number,
  aborted: boolean,
): HostedCatalogPullRetryDecision {
  if (aborted) return "aborted";
  return attempt < maxRetries ? "retry" : "exhausted";
}

/** Convert pending/digesting kinds into an explicit unavailable snapshot after pull retries exhaust. */
export function catalogPullFailureSnapshot(
  previous: Legacy.DirectoryCatalog,
  error: unknown,
  host: Pick<CatalogHost, "generation" | "revisions">,
  files?: true,
): Legacy.DirectoryCatalog {
  const failure = preserveFailure(error, {
    code: "native.unavailable",
    retry: "same-intent",
    diagnosticID: crypto.randomUUID(),
  });
  const revisions = host.revisions();
  const entries: Legacy.CatalogValues = {};
  for (const [kind, current] of Object.entries(previous.values)) {
    if (!current) continue;
    const nextValue = current.state === "digesting"
      ? {
        state: "unavailable" as const,
        failure,
        ...(current.value === undefined ? {} : { value: current.value }),
      }
      : current;
    const revision = revisions.observe(
      JSON.stringify([previous.directory, !!files, kind]),
      nextValue,
    );
    Object.assign(entries, { [kind]: { ...nextValue, revision } });
  }
  return {
    directory: previous.directory,
    generation: host.generation(),
    revision: revisions.observe(
      JSON.stringify([previous.directory, !!files]),
      { entries, paths: previous.paths },
    ),
    paths: previous.paths,
    values: entries,
  };
}

function watchCatalog(
  read: NonNullable<Contract.DirectoryCatalogCapability["watch"]>,
  directory: string,
  listener: (value: Legacy.DirectoryCatalog) => void,
  signal: AbortSignal,
  files: true | undefined,
  host: CatalogHost,
): Promise<Legacy.DirectoryCatalog> {
  const owned = AbortSignal.any([host.signal(), signal]);
  owned.throwIfAborted();
  const input = omitUndefined({
    workspace: directoryWorkspace(directory),
    files,
  });
  let pending = true;
  let dirty = false;
  let shown: number | undefined;
  let last: Legacy.DirectoryCatalog | undefined;
  let retries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  function clearRetry() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  async function pull() {
    const value = await host.result(read(input, host.call(owned)));
    owned.throwIfAborted();
    return catalogResult(directory, files, value, host);
  }

  // An answer's newer pull goes to the stream first, so the stream never
  // trails an answer that leaves its value out.
  const live = files ? undefined : liveCatalogWatches(host);
  const offered: LiveCatalogWatch = {
    directory,
    offer(value) {
      if (owned.aborted || shown !== undefined && value.revision <= shown) {
        return;
      }
      shown = value.revision;
      last = value;
      listener(value);
    },
  };
  live?.add(offered);

  async function update() {
    clearRetry();
    pending = true;
    try {
      while (dirty && !owned.aborted) {
        dirty = false;
        try {
          const value = await pull();
          retries = 0;
          last = value;
          if (shown !== value.revision) {
            shown = value.revision;
            listener(value);
          }
        } catch (error) {
          if (owned.aborted) return;
          host.failed(error);
          if (dirty) {
            // A fresh change edge arrived while the failed pull was in flight;
            // reset retries and pull immediately without losing the newer edge.
            retries = 0;
            continue;
          }
          const decision = decideHostedCatalogPullRetry(
            retries,
            HOSTED_CATALOG_PULL_RETRY_DELAYS_MS.length,
            owned.aborted,
          );
          if (decision === "retry") {
            const delay = HOSTED_CATALOG_PULL_RETRY_DELAYS_MS[retries] ??
              HOSTED_CATALOG_PULL_RETRY_DELAYS_MS.at(-1)!;
            retries++;
            dirty = true;
            retryTimer = setTimeout(function retryHostedCatalogPull() {
              retryTimer = undefined;
              if (!owned.aborted && dirty && !pending) void update();
            }, delay);
            break;
          }
          if (decision === "exhausted" && last) {
            const failedSnap = catalogPullFailureSnapshot(
              last,
              error,
              host,
              files,
            );
            last = failedSnap;
            if (shown !== failedSnap.revision) {
              shown = failedSnap.revision;
              listener(failedSnap);
            }
          }
        }
      }
    } finally {
      pending = false;
    }
  }

  const unobserve = host.observe(function changed() {
    clearRetry();
    retries = 0;
    dirty = true;
    if (!pending) void update();
  });
  function release() {
    clearRetry();
    live?.delete(offered);
    unobserve();
    owned.removeEventListener("abort", release);
  }
  owned.addEventListener("abort", release, { once: true });
  return pull().then(function initial(value) {
    pending = false;
    if (shown === undefined || value.revision > shown) {
      shown = value.revision;
      last = value;
    }
    if (dirty) void update();
    return value;
  }, function failed(error) {
    release();
    throw error;
  });
}

/** Whether a kind's read has ended. A value kept while the kind is read again
 * is not how that read ended. */
export function catalogReadSettled(
  value: Legacy.CatalogValue<unknown> | undefined,
): boolean {
  return value?.state === "ready" || value?.state === "unavailable";
}

/** Demand kinds and return the catalog their reads settled in. A kind that is
 * being read again by then is demanded again, while the catalog moves on. The
 * borrowed watch keeps the directory's values and reads from the first read
 * until they are returned, whether or not a browser's own watch is alive. */
async function answerCatalogDemand(
  ports: Required<
    Pick<Contract.DirectoryCatalogCapability, "watch" | "demand">
  >,
  directory: string,
  { kinds, intent }: Legacy.CatalogDemand,
  signal: AbortSignal | undefined,
  host: CatalogHost,
): Promise<Legacy.DirectoryCatalog> {
  const borrowed = new AbortController();
  const call = catalogCall(
    host,
    signal ? AbortSignal.any([borrowed.signal, signal]) : borrowed.signal,
  );
  const workspace = directoryWorkspace(directory);
  // Re-reading with the same call signal joins that one watch.
  async function pull() {
    const value = await host.result(ports.watch({ workspace }, call));
    call.signal.throwIfAborted();
    return catalogResult(directory, undefined, value, host);
  }
  try {
    const before = await pull();
    // One kind's failure must not end the wait for the others.
    const offered = kinds.filter((kind) => before.values[kind]);
    let open = offered;
    let previous: number | undefined;
    let catalog = before;
    while (open.length) {
      const reads = await Promise.allSettled(
        open.map((kind) =>
          host.result(ports.demand({ workspace, kinds: [kind], intent }, call))
        ),
      );
      const failed = reads.flatMap((read, at) =>
        read.status === "rejected"
          ? [{ kind: open[at], cause: read.reason }]
          : []
      );
      try {
        catalog = await pull();
      } catch (error) {
        throw failed.length ? failed[0].cause : error;
      }
      open = offered.filter((kind) =>
        !catalogReadSettled(catalog.values[kind])
      );
      const unsettled = failed.find(({ kind }) => open.includes(kind));
      if (unsettled) throw unsettled.cause;
      if (
        open.length && previous !== undefined && catalog.revision <= previous
      ) {
        throw new HarnessError(
          "native.unavailable",
          `The catalog did not settle while reading ${open.join(", ")}.`,
        );
      }
      previous = catalog.revision;
    }
    for (const watch of [...liveCatalogWatches(host)]) {
      if (watch.directory === directory) watch.offer(catalog);
    }
    return catalog;
  } finally {
    borrowed.abort();
  }
}

function catalogCall(host: CatalogHost, signal?: AbortSignal): Contract.Call {
  const life = host.signal();
  const owned = signal ? AbortSignal.any([life, signal]) : life;
  owned.throwIfAborted();
  return host.call(owned);
}

export function hostedCatalogs(
  ports: Contract.DirectoryCatalogCapability,
  declared: (name: string) => boolean,
  host: CatalogHost,
): Legacy.CatalogsCapability | undefined {
  const { watch, demand, refresh } = ports;
  if (
    !watch || !demand || !refresh || !declared("catalogs.directory.watch") ||
    !declared("catalogs.directory.demand") ||
    !declared("catalogs.directory.refresh")
  ) return undefined;
  return {
    watch(directory, listener, signal, files) {
      return watchCatalog(
        watch.bind(ports),
        directory,
        listener,
        signal,
        files,
        host,
      );
    },
    async demand(directory, { kinds, intent }, signal) {
      const call = catalogCall(host, signal);
      await host.result(
        demand.call(ports, {
          workspace: directoryWorkspace(directory),
          kinds,
          intent,
        }, call),
      );
      call.signal.throwIfAborted();
    },
    answer(directory, input, signal) {
      return answerCatalogDemand(
        { watch: watch.bind(ports), demand: demand.bind(ports) },
        directory,
        input,
        signal,
        host,
      );
    },
    async refresh(directory, signal, kinds) {
      const call = catalogCall(host, signal);
      await host.result(
        refresh.call(
          ports,
          omitUndefined({ workspace: directoryWorkspace(directory), kinds }),
          call,
        ),
      );
      call.signal.throwIfAborted();
    },
  };
}
