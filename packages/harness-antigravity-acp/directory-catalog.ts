// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Context,
  DirectoryCatalogDemandInput,
  DirectoryCatalogDemandResult,
  DirectoryCatalogRefreshResult,
  DirectoryCatalogWatchResult,
  EnvironmentView,
} from "@otk/contract";
import {
  type ConfigCatalog,
  configCatalogEqual,
  directoryAgentCatalog,
  mergeCliModels,
  mergeConfigCatalog,
  modelCatalog,
  parseCliModels,
  parseConfigCatalog,
  serializeConfigCatalog,
} from "./catalogs.ts";
import { modelsArgv } from "./profile.ts";

const CATALOG_STORAGE_KEY = "catalogs.directory.config";

export class DirectoryCatalog {
  models = false;
  agents = false;
  #cachedConfig?: ConfigCatalog;
  #cachedLoaded = false;
  #cachedLoad?: Promise<void>;
  #cliModelsRun?: {
    controller: AbortController;
    signal: AbortSignal;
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
        const parsed = parseConfigCatalog(result.value);
        if (parsed) {
          this.#cachedConfig = mergeConfigCatalog(parsed, this.#cachedConfig);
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

  observe(catalog: ConfigCatalog) {
    this.#publishConfig(mergeConfigCatalog(this.#cachedConfig, catalog));
  }

  #publishConfig(catalog: ConfigCatalog) {
    this.#catalogs(catalog);
    if (!catalog.model && !catalog.mode && !catalog.thoughtLevel) return;
    if (configCatalogEqual(this.#cachedConfig, catalog)) return;
    this.#cachedConfig = catalog;
    const storage = this.context.storage;
    if (storage) {
      void storage.put(
        { key: CATALOG_STORAGE_KEY, value: serializeConfigCatalog(catalog) },
        { signal: this.signal(undefined) },
      ).catch((error) => {
        this.context.log({
          text: `ACP directory catalog storage write failed: ${String(error)}`,
        });
      });
    }
    this.context.report.status({ changed: ["catalogs.directory"] });
  }

  async fetchCliModels(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const { home, process } = this.environment()?.facets ?? {};
    if (!this.connected() || !home || !process) return;

    let run = this.#cliModelsRun;
    if (!run) {
      const controller = new AbortController();
      const source = signal
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal;
      const call = { signal: this.signal(source, false) };
      const done = Promise.resolve().then(async () => {
        const { handle } = await process.run(
          { argv: modelsArgv(home.path) },
          call,
        );
        const { stdout, stderr } = await process.output({ handle }, call);
        const options = { signal: call.signal };
        const [output] = await Promise.all([
          new Response(stdout.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>(),
            options,
          )).text(),
          stderr.pipeTo(new WritableStream(), options),
        ]);
        call.signal.throwIfAborted();
        // The process facet has no exit code. The helper writes only on success.
        const catalog = parseCliModels(output);
        if (catalog) {
          this.#publishConfig(mergeCliModels(this.#cachedConfig, catalog));
        }
      }).catch(() => {
        if (!call.signal.aborted) {
          this.context.log({ text: "Could not read Antigravity CLI models." });
        }
      }).finally(() => {
        if (this.#cliModelsRun?.done === done) this.#cliModelsRun = undefined;
      });
      run = this.#cliModelsRun = { controller, signal: call.signal, done };
    }

    // A caller joining existing work can leave without cancelling the owner.
    if (signal) {
      const cancelled = Promise.withResolvers<never>();
      const cancel = () => cancelled.reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await Promise.race([run.done, cancelled.promise]);
        signal.throwIfAborted();
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } else {
      await run.done;
    }
    if (run.signal.aborted) await this.fetchCliModels(signal);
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
    if (!this.#cachedConfig?.model?.values.length) void this.fetchCliModels();
    return {
      paths: { style: "posix" },
      values: {
        models: { state: "ready", value: modelCatalog(this.#cachedConfig) },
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
