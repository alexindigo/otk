// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterCapabilities,
  DirectoryCatalogEntry,
  DirectoryCatalogValues,
  DirectoryCatalogWatchResult,
  SessionModelsResult,
  WorkspaceFact,
} from "@otk/contract";
import { refuseAction } from "./client.ts";
import { historyEntryFact } from "./history-mapping.ts";
import type { agents } from "./agents.ts";
import type { files } from "./files.ts";
import type { History } from "./history.ts";
import type { models as nativeModels } from "./models.ts";
import type { resources } from "./resources.ts";
import type { DirectoryCatalogs } from "./catalogs.ts";
import { questionFact } from "./report-facts.ts";

type NativeReads = {
  agents: ReturnType<typeof agents>;
  files: ReturnType<typeof files>;
  history: History;
  models: ReturnType<typeof nativeModels>;
  resources: ReturnType<typeof resources>;
};
type ModelCatalog = Awaited<ReturnType<NativeReads["models"]["listModels"]>>;
type Catalog = ReturnType<ReturnType<DirectoryCatalogs["acquire"]>["snapshot"]>;

function directory(workspace?: WorkspaceFact): string | undefined {
  if (workspace === undefined) return;
  if (workspace.kind === "directory" && workspace.path) return workspace.path;
  return refuseAction("params", "A native directory is required.");
}

function entry<T, U>(
  input: {
    state: "digesting" | "ready" | "unavailable";
    value?: T;
    failure?: DirectoryCatalogEntry<U>["failure"];
  } | undefined,
  map: (value: T) => U,
): DirectoryCatalogEntry<U> | undefined {
  if (!input) return;
  return {
    state: input.state === "digesting" ? "refreshing" : input.state,
    value: input.value === undefined ? undefined : map(input.value),
    failure: input.failure,
  };
}

function same<T>(value: T): T {
  return value;
}

function catalogFacts({ paths, values }: Catalog): DirectoryCatalogWatchResult {
  return {
    paths: { style: paths.style },
    values: {
      agents: entry(
        values.agents,
        (items) =>
          items.map((agent) => ({ ...agent, id: agent.id ?? agent.name })),
      ),
      models: entry(values.models, models),
      resources: entry(values.resources, same),
      resourceTemplates: entry(values.resourceTemplates, same),
      skills: entry(values.skills, same),
      commands: entry(values.commands, same),
      files: entry(values.files, same),
      questions: entry(
        values.questions,
        (items) =>
          items.map((item) => ({
            ...questionFact(item, true),
            ownerSessionID: item.sessionID as import("@otk/contract").SessionID,
          })),
      ),
      config: entry(
        values.config,
        (items) =>
          items.map(({ type, path, order, model, variant, defaultAgent }) => ({
            type,
            path,
            order,
            model,
            variant,
            defaultAgent,
          })),
      ),
      project: entry(values.project, same),
      repository: entry(values.repository, same),
    },
  };
}

function catalogKinds(
  kinds: readonly string[],
): (keyof DirectoryCatalogValues)[] {
  return kinds.flatMap(function known(kind) {
    switch (kind) {
      case "agents":
      case "models":
      case "resources":
      case "resourceTemplates":
      case "skills":
      case "commands":
      case "files":
      case "questions":
      case "config":
      case "project":
      case "repository":
        return [kind];
      default:
        return [];
    }
  });
}

export function directoryCatalog(
  catalogs: DirectoryCatalogs,
  changed: () => void,
): NonNullable<AdapterCapabilities["catalogs.directory"]> {
  const watches = new WeakMap<AbortSignal, Map<string, Catalog>>();
  return {
    watch({ workspace, files }, { signal }) {
      signal.throwIfAborted();
      const path = directory(workspace)!;
      let values = watches.get(signal);
      if (!values) watches.set(signal, values = new Map());
      const key = JSON.stringify([path, !!files]);
      if (files) {
        return Promise.resolve(
          catalogFacts(catalogs.retainFiles(path, signal)),
        );
      }
      if (!values.has(key)) {
        const lease = catalogs.acquire(path, true);
        const owned = values;
        owned.set(key, lease.snapshot());
        const stop = lease.subscribe(function updated() {
          const next = lease.snapshot();
          if (owned.get(key)?.revision === next.revision) return;
          owned.set(key, next);
          changed();
        });
        signal.addEventListener("abort", function release() {
          stop();
          lease.release();
          owned.delete(key);
        }, { once: true });
      }
      return Promise.resolve(catalogFacts(values.get(key)!));
    },
    async demand({ workspace, kinds, intent }, { signal }) {
      if (intent !== "warm" && intent !== "consumer") {
        return refuseAction("params", "Unknown directory catalog intent.");
      }
      await catalogs.demand(directory(workspace)!, {
        kinds: catalogKinds(kinds),
        intent: intent === "warm" ? "warm" : "consumer",
      }, signal);
      return {};
    },
    async refresh({ workspace, kinds }, { signal }) {
      signal.throwIfAborted();
      const lease = catalogs.acquire(directory(workspace)!, false, "read");
      try {
        await lease.refresh(signal, kinds && catalogKinds(kinds));
        signal.throwIfAborted();
        return {};
      } finally {
        lease.release();
      }
    },
  };
}

function models(catalog: ModelCatalog): SessionModelsResult {
  return {
    items: catalog.providers.flatMap(function provider({ id, name, models }) {
      return models.map(function model({ id: model, free, ...facts }) {
        return {
          ...facts,
          ref: { provider: id, model },
          providerName: name,
          free: free ?? undefined,
        };
      });
    }),
    defaults: catalog.default && [{ model: catalog.default }],
    providers: catalog.providers.map(function group({ models: _, ...facts }) {
      return facts;
    }),
    defaultState: catalog.defaultState,
    defaultVariant: catalog.defaultVariant,
    provenance: catalog.provenance,
  };
}

export function contractReads(ports: NativeReads): AdapterCapabilities {
  return {
    files: {
      async find({ id, query }, { signal }) {
        return { items: await ports.files.findFiles(id, query, signal) };
      },
    },
    history: {
      async entry({ id, message }, { signal }) {
        const entry = await ports.history.entry(id, message, signal);
        return entry ? { entry: historyEntryFact(entry) } : {};
      },
      async list({ workspace }, { signal }) {
        const items = await ports.history.listHistory(
          signal,
          directory(workspace),
        );
        return { items: items.map(historyEntryFact) };
      },
      async attachment({ ref }, { signal }) {
        const { name, mime, dataBase64 } = await ports.history.attachment({
          messageID: ref.message,
          partID: ref.part,
        }, signal);
        return { attachment: { name, mime, dataBase64 } };
      },
      async attachments({ refs }, { signal }) {
        const native = refs.map(function reference({ message, part }) {
          return { messageID: message, partID: part };
        });
        const items = await ports.history.attachments(native, signal);
        return {
          items: items.map(
            function attachment({ ref, part: { name, mime, dataBase64 } }) {
              return {
                ref: { message: ref.messageID, part: ref.partID },
                attachment: { name, mime, dataBase64 },
              };
            },
          ),
        };
      },
    },
    "catalogs.session": {
      async agents({ id }, { signal }) {
        const rows = await ports.agents.catalogAgents(id, signal);
        return {
          items: rows.map(function fact(row) {
            return { ...row, id: row.id ?? row.name };
          }),
        };
      },
      async models({ id }, { signal }) {
        return models(await ports.models.listModels(id, signal));
      },
      async resources({ id }, { signal }) {
        return { items: await ports.resources.listResources(id, signal) };
      },
    },
  };
}
