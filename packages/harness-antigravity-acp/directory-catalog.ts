// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Context,
  DirectoryCatalogDemandInput,
  DirectoryCatalogDemandResult,
  DirectoryCatalogRefreshResult,
  DirectoryCatalogWatchResult,
  EnvironmentView,
  PublicFailureFact,
} from "@otk/contract";
import {
  type ConfigCatalog,
  configCatalogEqual,
  directoryAgentCatalog,
  directoryChoices,
  mergeCliModels,
  mergeConfigCatalog,
  modelCatalog,
  parseCliModels,
  parseConfigCatalog,
  serializeConfigCatalog,
} from "./catalogs.ts";
import { decodeStorageRecord, encodeStorageRecord } from "./acp.ts";
import { modelsArgv, modelsProbeFailure } from "./profile.ts";
import { joined } from "./work.ts";

const CATALOG_STORAGE_KEY = "catalogs.directory.config";

/** Directory models reflect an active probe ahead of prior failure, keeping cached choices. */
export function directoryModelsEntry(
  config: ConfigCatalog | undefined,
  failure: PublicFailureFact | undefined,
  refreshing: boolean,
): NonNullable<DirectoryCatalogWatchResult["values"]["models"]> {
  const hasModels = !!config?.model?.values.length;
  const value = hasModels ? modelCatalog(config) : undefined;
  if (refreshing) {
    return {
      state: "refreshing",
      ...(value ? { value } : {}),
    };
  }
  if (failure) {
    return {
      state: "unavailable",
      ...(value ? { value } : {}),
      failure,
    };
  }
  if (value) {
    return {
      state: "ready",
      value,
    };
  }
  return { state: "unavailable" };
}

export class DirectoryCatalog {
  models = false;
  agents = false;
  #cachedConfig?: ConfigCatalog;
  #cachedLoaded = false;
  #cachedLoad?: Promise<void>;
  #modelFailure?: PublicFailureFact;
  #cliModelsRun?: {
    controller: AbortController;
    done: Promise<void>;
  };

  constructor(
    readonly context: Context,
    readonly life: () => AbortController | undefined,
    readonly environment: () => EnvironmentView | undefined,
    readonly connected: () => boolean,
    readonly signal: (signal?: AbortSignal, finite?: boolean) => AbortSignal,
  ) {}

  abort() {
    this.#cliModelsRun?.controller.abort();
  }

  reset() {
    const cliModelsRun = this.#cliModelsRun;
    this.#cachedConfig = undefined;
    this.#cachedLoaded = false;
    this.#cachedLoad = undefined;
    this.#modelFailure = undefined;
    this.#cliModelsRun = undefined;
    return cliModelsRun?.done;
  }

  async ensureCached(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.#cachedLoaded) return;
    const storage = this.context.storage;
    if (!storage) {
      this.#cachedLoaded = true;
      return;
    }
    if (!this.#cachedLoad) {
      const life = this.life();
      const run = storage.get(
        { key: CATALOG_STORAGE_KEY },
        { signal: this.signal(signal) },
      ).then((result) => {
        if (this.life() !== life) return;
        const parsed = parseConfigCatalog(decodeStorageRecord(result.value));
        if (parsed) {
          this.#cachedConfig = directoryChoices(
            mergeConfigCatalog(parsed, this.#cachedConfig),
          );
        }
        this.#cachedLoaded = true;
      }, (error) => {
        if (this.life() !== life) return;
        this.context.log({
          text: `ACP directory catalog storage read failed: ${String(error)}`,
        });
        this.#cachedLoaded = true;
      }).finally(() => {
        if (this.#cachedLoad === run) this.#cachedLoad = undefined;
      });
      this.#cachedLoad = run;
    }
    await this.#cachedLoad;
    signal?.throwIfAborted();
  }

  observe(catalog: ConfigCatalog): boolean {
    this.#catalogs(catalog);
    if (!catalog.model && !catalog.mode && !catalog.thoughtLevel) return false;
    const merged = directoryChoices(
      mergeConfigCatalog(this.#cachedConfig, directoryChoices(catalog)),
    );
    const recovered = !!catalog.model?.values.length && !!this.#modelFailure;
    if (catalog.model?.values.length) this.#modelFailure = undefined;
    if (!recovered && configCatalogEqual(this.#cachedConfig, merged)) {
      return false;
    }
    this.#cachedConfig = merged;
    const storage = this.context.storage;
    if (storage) {
      void storage.put(
        {
          key: CATALOG_STORAGE_KEY,
          value: encodeStorageRecord(serializeConfigCatalog(merged)),
        },
        { signal: this.signal(undefined) },
      ).catch((error) => {
        this.context.log({
          text: `ACP directory catalog storage write failed: ${String(error)}`,
        });
      });
    }
    this.context.report.status({ changed: ["catalogs.directory"] });
    return true;
  }

  async fetchCliModels(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { home, process } = this.environment()?.facets ?? {};
    if (!this.connected() || !home || !process) return;

    let run = this.#cliModelsRun;
    if (!run) {
      const controller = new AbortController();
      const call = { signal: this.signal(controller.signal) };
      const shouldNotifyStart = !!this.#modelFailure ||
        !!this.#cachedConfig?.model?.values.length;
      this.#modelFailure = undefined;
      let settled = false;
      const finishRun = () => {
        if (!settled && this.#cliModelsRun?.done === done) {
          settled = true;
          this.#cliModelsRun = undefined;
        }
      };
      const done = Promise.resolve().then(async () => {
        const { handle } = await process.run(
          { argv: modelsArgv(home.path) },
          call,
        );
        const { stdout, stderr } = await process.output({ handle }, call);
        const [output, diagnostic] = await Promise.all([
          new Response(stdout).text(),
          new Response(stderr).text(),
        ]);
        call.signal.throwIfAborted();
        // The process facet has no exit code. The helper writes only on success.
        const catalog = parseCliModels(output);
        finishRun();
        if (catalog) {
          const notified = this.observe(
            mergeCliModels(this.#cachedConfig, catalog),
          );
          if (!notified) {
            this.context.report.status({ changed: ["catalogs.directory"] });
          }
        } else this.#unavailable(modelsProbeFailure(diagnostic));
      }).catch(() => {
        finishRun();
        if (!call.signal.aborted) {
          this.#unavailable("Could not read Antigravity CLI models.");
        }
      }).finally(() => {
        finishRun();
      });
      run = this.#cliModelsRun = { controller, done };
      if (shouldNotifyStart) {
        this.context.report.status({ changed: ["catalogs.directory"] });
      }
    }

    await joined(run.done, signal);
    if (run.controller.signal.aborted) await this.fetchCliModels(signal);
  }

  async watch(signal: AbortSignal): Promise<DirectoryCatalogWatchResult> {
    signal.throwIfAborted();
    await this.ensureCached(signal);
    signal.throwIfAborted();
    if (!this.connected()) {
      return {
        paths: { style: "posix" },
        values: {
          models: { state: "unavailable" },
          agents: { state: "unavailable" },
        },
      };
    }
    if (!this.#cachedConfig?.model?.values.length && !this.#modelFailure) {
      void this.fetchCliModels();
    }
    return {
      paths: { style: "posix" },
      values: {
        models: directoryModelsEntry(
          this.#cachedConfig,
          this.#modelFailure,
          !!this.#cliModelsRun,
        ),
        agents: {
          state: "ready",
          value: directoryAgentCatalog(this.#cachedConfig),
        },
      },
    };
  }

  async demand(
    input: DirectoryCatalogDemandInput,
    signal: AbortSignal,
  ): Promise<DirectoryCatalogDemandResult> {
    signal.throwIfAborted();
    if (input.intent !== "warm" && input.intent !== "consumer") return {};
    await this.ensureCached(signal);
    if (!this.#cachedConfig?.model?.values.length) {
      if (input.intent === "consumer") await this.fetchCliModels(signal);
      else void this.fetchCliModels();
    }
    return {};
  }

  async refresh(signal: AbortSignal): Promise<DirectoryCatalogRefreshResult> {
    signal.throwIfAborted();
    await this.ensureCached(signal);
    await this.fetchCliModels(signal);
    return {};
  }

  #unavailable(reason: string) {
    this.#modelFailure = {
      code: "native.unavailable",
      retry: "same-intent",
      diagnosticID: "antigravity-models-probe",
      facts: { reason },
    };
    this.context.log({ text: reason });
    this.context.report.status({ changed: ["catalogs.directory"] });
  }

  #catalogs(catalog: ConfigCatalog) {
    const models = this.models || !!catalog.model,
      agents = this.agents || !!catalog.mode;
    if (models === this.models && agents === this.agents) return;
    this.models = models;
    this.agents = agents;
    this.context.report.status({
      capabilities: [
        "sessions.create",
        "sessions.live.hold",
        "sessions.live.release",
        "prompt.send",
        "prompt.abort",
        "permissions.list",
        "permissions.reply",
        "catalogs.directory.watch",
        "catalogs.directory.demand",
        "catalogs.directory.refresh",
        ...(models ? ["catalogs.session.models"] : []),
        ...(agents ? ["catalogs.session.agents"] : []),
      ],
    });
  }
}
