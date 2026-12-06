// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AgentOption,
  ModelCatalog,
  ModelRef,
  Preferences,
} from "@otk/protocol";
import type { Draft, DraftChange } from "./drafts.ts";
import type { ToolCompletionSource } from "./session.ts";
import { createState, type StateFactory } from "./state.ts";
import {
  catalogChoices,
  catalogPending,
  createCatalogResource,
} from "./catalog-resource.ts";
import type { DirectoryCatalogLease } from "./directory-catalogs.ts";
import {
  type CatalogState,
  createModelCatalog,
  type ModelCatalogOwner,
} from "./model-catalog.ts";
import {
  agentIdentity,
  chooseAgent,
  chooseModel,
  chooseVariant,
  effectiveSelection,
  type PromptChoices,
  type PromptSelection,
  type PromptSelectionContext,
} from "./prompt-selection.ts";
import {
  modelGroups,
  modelKey,
  type ModelPickerGroup,
} from "./model-groups.ts";
import {
  recordRecentModel,
  toggleFavouriteModel,
} from "./model-preferences.ts";

export interface ComposerConnection {
  /** Identity of a welcomed connection, not merely its persistent transport object. */
  key: unknown;
  connected: boolean;
  agents: boolean;
  models: boolean;
}
export type ComposerCatalog<T> = CatalogState<T>;
export type ComposerPickerKind = "mode" | "model" | "effort";
export type ComposerPickerRequest = {
  kind: ComposerPickerKind;
  reason: "pointer" | "keyboard";
};
type NonEmpty<T> = readonly [T, ...T[]];
export type ComposerPicker<T> =
  | { tag: "choices"; rows: NonEmpty<T> }
  | { tag: "status"; rows?: never };
function picker<T>(rows: readonly T[]): ComposerPicker<T> {
  return rows.length
    ? { tag: "choices", rows: rows as NonEmpty<T> }
    : { tag: "status" };
}
export interface ComposerSelectionState {
  connected: boolean;
  picker?: ComposerPickerRequest;
  readonly pending: boolean;
  agents: ComposerCatalog<AgentOption[]>;
  models: ComposerCatalog<ModelCatalog>;
}
export interface ComposerSelectionOptions {
  draft(): Draft;
  change(change: DraftChange): Draft;
  context(): PromptSelectionContext["context"];
  connection(): ComposerConnection;
  load: {
    agents(signal: AbortSignal): Promise<AgentOption[]>;
    models(signal: AbortSignal): Promise<ModelCatalog>;
  };
  prefs: {
    get(): Pick<Preferences, "models.favourite" | "models.recent">;
    /** Shipped composition already serializes each preference in its owner. */
    publishFirst?: true;
    set(
      key: "models.favourite" | "models.recent",
      value: ModelRef[],
    ): Promise<unknown>;
  };
  factory?: StateFactory;
  onToolCompleted?: ToolCompletionSource;
  /** Borrow the session's catalog; only standalone consumers create their own. */
  modelCatalog?: ModelCatalogOwner;
  directoryCatalog?: DirectoryCatalogLease;
}
export interface ComposerSelection {
  state: ComposerSelectionState;
  subscribe(listener: (state: ComposerSelectionState) => void): () => void;
  connect(connection?: ComposerConnection): void;
  dispose(): void;
  ready(): Promise<void>;
  openPicker(
    kind: ComposerPickerKind,
    reason: ComposerPickerRequest["reason"],
  ): void;
  closePicker(kind: ComposerPickerKind): void;
  openAgents(): void;
  openModels(): void;
  refreshAgents(): Promise<void>;
  refreshModels(): Promise<void>;
  selection(draft?: Draft): PromptSelection;
  agentPicker(): ComposerPicker<AgentOption>;
  modelPicker(): ComposerPicker<ModelPickerGroup>;
  selectedModelKey(): string | undefined;
  catalogKnown(): boolean;
  chooseAgent(name: string): void;
  chooseModel(model: ModelRef): void;
  pickModel(model: ModelRef): void;
  chooseVariant(variant: string | undefined): void;
  cycleAgent(delta: number): Promise<void>;
  cycleVariant(): void;
  toggleFavourite(model: ModelRef): Promise<void>;
  recordSent(
    selection: PromptChoices,
    mode: Draft["mode"],
    handled: boolean,
  ): Promise<void>;
}

/** Session-owned next-prompt data and intents, independent of UI and transport. */
export function createComposerSelection(
  options: ComposerSelectionOptions,
): ComposerSelection {
  // For a scoped composer both kinds borrow the same lease. The session model
  // binding may temporarily retire during bootstrap even while the lease has
  // published its replacement generation.
  const borrowedModels = options.directoryCatalog?.view("models") ??
    options.modelCatalog;
  const models = borrowedModels ?? createModelCatalog({
    connection: () => {
      const c = options.connection();
      return { key: c.key, connected: c.connected, available: c.models };
    },
    load: options.load.models,
  });
  const agents = options.directoryCatalog?.view(
    "agents",
    (agents) => agents.filter((agent) => agent.primary),
  ) ?? createCatalogResource({
    connection: () => {
      const c = options.connection();
      return { key: c.key, connected: c.connected, available: c.agents };
    },
    load: options.load.agents,
  });
  const current: Pick<ComposerSelectionState, "connected" | "picker"> = {
    connected: false,
  };
  // Like createDrafts, owner data is invocation-current even when a framework
  // publishes its notification later. The factory stores only invalidation.
  const store = (options.factory ?? createState)({ revision: 0 });
  const state: ComposerSelectionState = {
    get pending() {
      const directory = options.directoryCatalog?.state;
      return catalogPending(state.agents) || catalogPending(state.models) ||
        (state.connected && !!directory && !directory.catalog &&
          !directory.watchFailure);
    },
    get connected() {
      void store.state.revision;
      return current.connected;
    },
    get picker() {
      void store.state.revision;
      return current.picker;
    },
    get agents() {
      void store.state.revision;
      return agents.state;
    },
    get models() {
      void store.state.revision;
      return models.state;
    },
  };
  const update = (change: (value: typeof current) => void) => {
    change(current);
    store.update((value) => {
      value.revision++;
    });
  };
  let alive = true, generation = 0, connection: ComposerConnection | undefined;
  let changed!: () => void;
  let invalidated = new Promise<void>((resolve) => {
    changed = resolve;
  });
  const stopAgents = agents.subscribe(() => {
    if (alive) update(() => {});
  });
  const stopModels = models.subscribe(() => {
    if (alive) update(() => {});
  });
  const connect = (next = options.connection()) => {
    if (!alive) return;
    if (
      connection && Object.is(next.key, connection.key) &&
      next.connected === connection.connected &&
      next.agents === connection.agents && next.models === connection.models
    ) return;
    connection = { ...next };
    generation++;
    changed();
    invalidated = new Promise<void>((resolve) => {
      changed = resolve;
    });
    update((value) => {
      value.connected = next.connected;
    });
    agents.connect({
      key: next.key,
      connected: next.connected,
      available: next.agents,
    });
    models.connect(
      borrowedModels
        ? undefined
        : { key: next.key, connected: next.connected, available: next.models },
    );
  };
  const context = (): PromptSelectionContext => ({
    context: options.context(),
    agents: state.agents.value ?? [],
    catalog: state.models.value,
  });
  const selection = (draft = options.draft()) =>
    effectiveSelection(draft, context());
  const agentPicker = () => picker(catalogChoices(state.agents) ?? []);
  const modelPicker = () =>
    picker(modelGroups(
      catalogChoices(state.models),
      options.prefs.get()["models.favourite"],
      options.prefs.get()["models.recent"],
      selection().model.value,
    ));
  const ready = async () => {
    while (alive) {
      connect();
      if (!state.connected) return;
      const at = generation;
      await Promise.race([
        Promise.all([agents.settle(), models.settle()]),
        invalidated,
      ]);
      connect();
      if (
        at === generation && !catalogPending(state.agents) &&
        !catalogPending(state.models)
      ) return;
    }
  };
  let cycles = Promise.resolve(), writes = Promise.resolve();
  const save = (action: () => Promise<unknown>): Promise<void> => {
    const task = writes.then(action).then(() => {});
    writes = task.catch(() => {});
    return task;
  };
  const owner: ComposerSelection = {
    state,
    subscribe: (listener) => store.subscribe(() => listener(state)),
    connect,
    dispose() {
      alive = false;
      stopAgents();
      agents.dispose();
      stopModels();
      if (!borrowedModels) models.dispose();
      stopTools?.();
      generation++;
      changed();
    },
    ready,
    openPicker(kind, reason) {
      if (!alive) return;
      update((value) => value.picker = { kind, reason });
      if (kind === "mode") owner.openAgents();
      if (kind === "model" || kind === "effort") owner.openModels();
    },
    closePicker(kind) {
      if (alive && current.picker?.kind === kind) {
        update((value) => value.picker = undefined);
      }
    },
    openAgents() {
      connect();
      if (state.agents.tag === "first-loading") void agents.settle();
    },
    openModels() {
      connect();
      // A complete publication is usable throughout its refresh. Only the
      // first publication needs consumer promotion; opening never joins I/O.
      if (state.models.tag === "first-loading") void models.settle();
    },
    refreshAgents() {
      connect();
      return agents.refresh();
    },
    refreshModels() {
      connect();
      return models.refresh();
    },
    selection,
    agentPicker,
    modelPicker,
    catalogKnown: () => catalogChoices(state.models) !== undefined,
    selectedModelKey: () => {
      const model = selection().model.value;
      return model && modelKey(model);
    },
    chooseAgent(name) {
      if (
        alive &&
        agentPicker().rows?.some((agent) => agentIdentity(agent) === name)
      ) {
        options.change((draft) => chooseAgent(draft, name, context()));
      }
    },
    chooseModel(model) {
      if (alive) {
        options.change((draft) => chooseModel(draft, model, context()));
      }
    },
    pickModel(model) {
      const key = modelKey(model);
      if (
        modelPicker().rows?.some((group) =>
          group.items.some((item) => item.key === key)
        )
      ) {
        owner.chooseModel(model);
      }
    },
    chooseVariant(variant) {
      if (alive) {
        options.change((draft) => chooseVariant(draft, variant, context()));
      }
    },
    cycleAgent(delta) {
      const task = cycles.then(() => {
        connect();
        if (!alive || !state.connected || agentPicker().tag !== "choices") {
          return;
        }
        options.change((draft) => {
          const input = context(), items = agentPicker().rows;
          if (!items) return draft;
          const index = Math.max(
            0,
            items.findIndex((agent) =>
              agentIdentity(agent) === selection(draft).agent.value
            ),
          );
          return chooseAgent(
            draft,
            agentIdentity(items[(index + delta + items.length) % items.length]),
            input,
          );
        });
      });
      cycles = task.catch(() => {});
      return task;
    },
    cycleVariant() {
      if (!alive) return;
      options.change((draft) => {
        const current = selection(draft);
        if (!current.variantSelectable || !owner.catalogKnown()) {
          return draft;
        }
        const variants = [undefined, ...current.model.variants];
        return chooseVariant(
          draft,
          variants[
            (variants.indexOf(current.variantChoice) + 1) % variants.length
          ],
          context(),
        );
      });
    },
    toggleFavourite(model) {
      const captured = { ...model };
      const write = () =>
        options.prefs.set(
          "models.favourite",
          toggleFavouriteModel(
            options.prefs.get()["models.favourite"],
            captured,
          ),
        );
      return options.prefs.publishFirst ? write().then(() => {}) : save(write);
    },
    recordSent(sent, mode, handled) {
      if (handled || mode !== "normal" || !sent.model) return Promise.resolve();
      const model = { ...sent.model };
      return save(() =>
        options.prefs.set(
          "models.recent",
          recordRecentModel(options.prefs.get()["models.recent"], model),
        )
      );
    },
  };
  const switched = new Set<string>();
  const stopTools = options.onToolCompleted?.((part) => {
    if (part.call.status !== "completed") {
      return;
    }
    const name = part.call.selectionIntent?.agent;
    if (!name || switched.has(part.id)) return;
    switched.add(part.id);
    // Use exactly the manual intent, including the agent's configured choices.
    // Readiness follows reconnect generations and disposal cancels late intents.
    void ready().then(() => {
      if (alive) owner.chooseAgent(name);
    });
  });
  return owner;
}
