// SPDX-License-Identifier: LGPL-3.0-only
import type { CatalogSnapshotValues } from "@otk/contract";
import { NativeOperationFailure as OperationFailure } from "./native-failures.ts";
import { Client } from "./client.ts";
import type { Directory } from "./directory.ts";
import type { DirectoryCatalogs } from "./catalogs.ts";
type ModelCatalog = CatalogSnapshotValues["models"];

/** Connected metadata from GET /config/providers on supported stock 1.x natives. */
export interface Providers {
  providers: {
    id: string;
    name: string;
    models: Record<string, {
      id: string;
      name: string;
      variants?: Record<string, unknown>;
      status: "alpha" | "beta" | "active" | "deprecated";
      cost?: {
        input: number;
        output?: number;
        cache?: { read: number; write: number };
      };
      limit?: { context: number };
      release_date?: string;
    }>;
  }[];
}

export function models(
  client: Client,
  directory: Directory,
  catalogs?: DirectoryCatalogs,
) {
  return {
    async listModels(
      sessionID: string,
      signal?: AbortSignal,
    ): Promise<ModelCatalog> {
      signal?.throwIfAborted();
      const path = await directory.resolve(sessionID, signal);
      signal?.throwIfAborted();
      if (catalogs) {
        return await catalogs.get(path, "models", signal);
      }
      return await readModelCatalog(client, path, signal);
    },
  };
}

export function modelCatalogOrigin(
  { modelcatalogurl, url }: Client["cfg"],
): string | undefined {
  const endpoint = modelcatalogurl ? URL.parse(modelcatalogurl) : null;
  const servingURL = URL.parse(url);
  if (
    !endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
    !(endpoint.hostname === "localhost" || endpoint.hostname === "[::1]" ||
      /^127\.(?:\d+\.){2}\d+$/.test(endpoint.hostname)) ||
    endpoint.username || endpoint.password || endpoint.pathname !== "/" ||
    endpoint.search || endpoint.hash || !servingURL ||
    endpoint.origin === servingURL.origin
  ) return;
  return endpoint.origin;
}

/** Both native phases use only the companion, including legacy capability reads. */
export async function readModelCatalog(
  serving: Client,
  directory: string,
  signal?: AbortSignal,
  admission?: Client["admission"],
): Promise<ModelCatalog> {
  signal?.throwIfAborted();
  if (!directory) {
    throw new OperationFailure("rejected", "native.rejected", undefined, {
      reason: "Model discovery requires an exact directory.",
    });
  }
  const origin = modelCatalogOrigin(serving.cfg);
  if (!origin) {
    const reason =
      "Set harness.modelcatalogurl to the distinct loopback V1 model server origin.";
    throw new OperationFailure("unavailable", "native.unavailable", undefined, {
      reason,
    });
  }
  const companion = new Client(
    { ...serving.cfg, url: origin },
    (input, init) => serving.fetcher(input, { ...init, redirect: "error" }),
    serving.wait,
    admission,
  );
  const options = { lane: "isolated" as const, query: { directory }, signal };
  // The standalone capability has no worker turn to borrow. Keep both
  // requests in its caller's lifetime, as before; scheduled reads use the
  // single companion permit sequentially.
  if (!admission) {
    const [native, config] = await Promise.all([
      companion.json<Providers>("/config/providers", options),
      companion.json<{ model?: string }>("/config", options),
    ]);
    return mapModels(native, config);
  }
  const native = await companion.json<Providers>("/config/providers", options);
  signal?.throwIfAborted();
  const config = await companion.json<{ model?: string }>("/config", options);
  return mapModels(native, config);
}

export function mapModels(
  native: Providers,
  config: { model?: string },
): ModelCatalog {
  const catalog: ModelCatalog = {
    defaultState: "unknown",
    providers: native.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      models: Object.values(provider.models).map((model) => ({
        id: model.id,
        name: model.name,
        variants: Object.keys(model.variants ?? {}),
        status: model.status,
        free: free(model.cost),
        ...([
            model.cost?.input,
            model.cost?.output,
            model.cost?.cache?.read,
            model.cost?.cache?.write,
          ].every((rate) =>
            typeof rate === "number" && Number.isFinite(rate) && rate >= 0
          )
          ? {
            cost: {
              input: model.cost!.input,
              output: model.cost!.output!,
              cache: {
                read: model.cost!.cache!.read,
                write: model.cost!.cache!.write,
              },
            },
          }
          : {}),
        ...(Number.isFinite(model.limit?.context) &&
            model.limit!.context > 0
          ? { contextLimit: model.limit!.context }
          : {}),
        ...(model.release_date ? { releaseDate: model.release_date } : {}),
      })),
    })),
  };
  const separator = config.model?.indexOf("/") ?? -1;
  if (separator > 0) {
    const provider = config.model!.slice(0, separator);
    const model = config.model!.slice(separator + 1);
    if (
      catalog.providers.some((entry) =>
        entry.id === provider &&
        entry.models.some((entry) => entry.id === model)
      )
    ) {
      catalog.default = { provider, model };
      catalog.defaultState = "configured";
    }
  }
  return catalog;
}

/** Unknown rates cannot establish free; any reported positive rate establishes paid. */
function free(
  cost: Providers["providers"][number]["models"][string]["cost"],
): boolean | null {
  const rates = [
    cost?.input,
    cost?.output,
    cost?.cache?.read,
    cost?.cache?.write,
  ];
  if (
    rates.some((rate) =>
      typeof rate === "number" && Number.isFinite(rate) && rate > 0
    )
  ) return false;
  return rates.every((rate) => rate === 0) ? true : null;
}
