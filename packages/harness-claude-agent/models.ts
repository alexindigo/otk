// SPDX-License-Identifier: LGPL-3.0-only
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";
import type {
  Context,
  DirectoryCatalogDemandInput,
  DirectoryCatalogWatchResult,
  ModelFact,
  SessionModelsResult,
} from "@otk/contract";
import { object, objects, text } from "./failure.ts";
import { modelFact, providerID } from "./messages.ts";

const storageKey = "models";
const providerName = "Anthropic";

/** Claude Code's own list; its effort levels are OTK's variants. */
export function modelCatalog(
  models: readonly ModelInfo[],
): SessionModelsResult {
  return {
    items: models.map(({ value, displayName, supportedEffortLevels }) => ({
      ref: modelFact(value),
      name: displayName,
      providerName,
      status: "active",
      ...(supportedEffortLevels?.length &&
        { variants: [...supportedEffortLevels] }),
    })),
    ...(models.some(({ value }) => value === "default") &&
      { defaults: [{ model: modelFact("default") }] }),
    defaultState: "configured",
    providers: [{ id: providerID, name: providerName }],
  };
}

/** Transcripts name the exact model; the list has aliases for some of them. */
export function listedModel(
  models: readonly ModelInfo[],
  model: string,
): ModelFact {
  const listed = models.find(({ value }) => value === model) ??
    models.find(({ value, resolvedModel }) =>
      resolvedModel === model && value !== "default"
    );
  return modelFact(listed?.value ?? model);
}

function storedModels(value: unknown): ModelInfo[] {
  return objects(object(value)?.models).filter((row) =>
    text(row.value) && text(row.displayName)
  ) as unknown as ModelInfo[];
}

/** The models offered for new sessions. The list needs a running `claude`, so
 * the last one is kept and shown until it is asked for again. */
export class ModelCatalog {
  #models: ModelInfo[] = [];
  #failed = false;
  #loading?: Promise<void>;
  #stored?: Promise<void>;

  constructor(
    private readonly context: Pick<Context, "log" | "report" | "storage">,
    private readonly read: () => Promise<ModelInfo[]>,
  ) {}

  get models(): readonly ModelInfo[] {
    return this.#models;
  }

  #restore(signal: AbortSignal): Promise<void> {
    return this.#stored ??=
      this.context.storage?.get({ key: storageKey }, { signal }).then(
        ({ value }) => {
          if (!this.#models.length) this.#models = storedModels(value);
        },
        () => {
          this.#stored = undefined;
        },
      ) ?? Promise.resolve();
  }

  async watch(signal: AbortSignal): Promise<DirectoryCatalogWatchResult> {
    await this.#restore(signal);
    signal.throwIfAborted();
    const known = this.#models.length > 0;
    return {
      paths: { style: "posix" },
      values: {
        models: {
          state: known
            ? "ready"
            : this.#failed && !this.#loading
            ? "unavailable"
            : "refreshing",
          ...(known && { value: modelCatalog(this.#models) }),
        },
        agents: { state: "unsupported" },
      },
    };
  }

  async demand(
    { intent, kinds }: DirectoryCatalogDemandInput,
    signal: AbortSignal,
  ) {
    if (!kinds.includes("models")) return {};
    if (intent !== "warm" && intent !== "consumer") return {};
    await this.#restore(signal);
    signal.throwIfAborted();
    if (this.#models.length) return {};
    const loading = this.refresh();
    if (intent === "consumer") await loading;
    return {};
  }

  refresh(): Promise<void> {
    return this.#loading ??= this.read().then((models) => {
      this.#failed = false;
      this.observe(models);
    }, () => {
      this.#failed = true;
      this.context.log({ text: "Could not read Claude Code's models." });
      this.context.report.status({ changed: ["catalogs.directory"] });
    }).finally(() => {
      this.#loading = undefined;
    });
  }

  observe(models: ModelInfo[]) {
    if (JSON.stringify(models) === JSON.stringify(this.#models)) return;
    this.#models = models;
    void this.context.storage?.put({ key: storageKey, value: { models } }, {
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
    this.context.report.status({ changed: ["catalogs.directory"] });
  }
}
