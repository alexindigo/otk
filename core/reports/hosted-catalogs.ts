// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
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

  async function pull() {
    const value = await host.result(read(input, host.call(owned)));
    owned.throwIfAborted();
    return catalogResult(directory, files, value, host);
  }

  async function update() {
    pending = true;
    try {
      while (dirty && !owned.aborted) {
        dirty = false;
        try {
          const value = await pull();
          if (dirty || shown === value.revision) continue;
          shown = value.revision;
          listener(value);
        } catch (error) {
          if (!owned.aborted) host.failed(error);
        }
      }
    } finally {
      pending = false;
    }
  }

  const unobserve = host.observe(function changed() {
    dirty = true;
    if (!pending) void update();
  });
  function release() {
    unobserve();
    owned.removeEventListener("abort", release);
  }
  owned.addEventListener("abort", release, { once: true });
  return pull().then(function initial(value) {
    pending = false;
    shown = value.revision;
    if (dirty) void update();
    return value;
  }, function failed(error) {
    release();
    throw error;
  });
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
