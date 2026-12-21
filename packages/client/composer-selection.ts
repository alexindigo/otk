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
  type CatalogOwner,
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
  chooseSlot,
  chooseVariant,
  effectiveSelection,
  type PromptChoices,
  type PromptSelection,
  type PromptSelectionContext,
} from "./prompt-selection.ts";
import {
  DEFAULT_MODEL_SENTINEL,
  mergedModelGroups,
  modelGroups,
  modelKey,
  type ModelPickerGroup,
  type SlottedModelCatalog,
} from "./model-groups.ts";
import {
  migrateModelPreferences,
  recordRecentModel,
  slottedModelKey,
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
  agents: ComposerCatalog<readonly AgentOption[]>;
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
  /** Use the session's catalog when one is attached. */
  modelCatalog?: ModelCatalogOwner;
  directoryCatalog?: DirectoryCatalogLease;
  /** Reactive directory catalog getter (for draft slot switching & draft->session). */
  activeDirectoryCatalog?(): DirectoryCatalogLease | undefined;
  /** Unified U10 slotted model catalogs across adapters in a draft's place. */
  slottedModels?(): readonly SlottedModelCatalog[];
  /** Active adapter slot kind for the current draft. */
  activeSlot?(): string | undefined;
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
  activeSlotLabel?(): string | undefined;
  catalogKnown(): boolean;
  chooseAgent(name: string): void;
  chooseModel(model: ModelRef): void;
  pickModel(model: ModelRef): void;
  pickSlottedModel?(slot: string, model: ModelRef, defaultOffer?: true): void;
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

/** Resolve the composer's currently active directory catalog lease, falling back to the initial lease. */
export function resolveActiveDirectoryCatalog(
  options: Pick<
    ComposerSelectionOptions,
    "activeDirectoryCatalog" | "directoryCatalog"
  >,
): DirectoryCatalogLease | undefined {
  return options.activeDirectoryCatalog?.() ?? options.directoryCatalog;
}

interface DirectoryViews {
  agents: CatalogOwner<readonly AgentOption[]>;
  models: CatalogOwner<ModelCatalog>;
}

export interface ActiveDirectoryViews {
  readonly lease: DirectoryCatalogLease | undefined;
  readonly agents: DirectoryViews["agents"] | undefined;
  readonly models: DirectoryViews["models"] | undefined;
  sync(): DirectoryCatalogLease | undefined;
  dispose(): void;
}

/** Reading a view never changes which lease the composer subscribes to. */
export function createActiveDirectoryViews(
  resolve: () => DirectoryCatalogLease | undefined,
  onChange: () => void,
): ActiveDirectoryViews {
  const views = new WeakMap<DirectoryCatalogLease, DirectoryViews>();
  let currentLease: DirectoryCatalogLease | undefined;
  let stopAgents: (() => void) | undefined;
  let stopModels: (() => void) | undefined;
  let disposed = false;
  function viewsFor(lease: DirectoryCatalogLease | undefined) {
    if (!lease) return;
    let current = views.get(lease);
    if (!current) {
      current = {
        agents: lease.view(
          "agents",
          (list) => list.filter((agent) => agent.primary),
        ),
        models: lease.view("models"),
      };
      views.set(lease, current);
    }
    return current;
  }
  function unsubscribe() {
    stopAgents?.();
    stopModels?.();
    stopAgents = undefined;
    stopModels = undefined;
  }
  return {
    get lease() {
      return currentLease;
    },
    get agents() {
      return disposed ? undefined : viewsFor(resolve())?.agents;
    },
    get models() {
      return disposed ? undefined : viewsFor(resolve())?.models;
    },
    sync() {
      if (disposed) return;
      const next = resolve();
      if (next === currentLease) return currentLease;
      unsubscribe();
      currentLease = next;
      const current = viewsFor(next);
      stopAgents = current?.agents.subscribe(onChange);
      stopModels = current?.models.subscribe(onChange);
      onChange();
      return currentLease;
    },
    dispose() {
      disposed = true;
      unsubscribe();
      currentLease = undefined;
    },
  };
}

/** Session-owned next-prompt data and intents, independent of UI and transport. */
export function createComposerSelection(
  options: ComposerSelectionOptions,
): ComposerSelection {
  const fallbackModels = createModelCatalog({
    connection: () => {
      const c = options.connection();
      return {
        key: c.key,
        connected: c.connected,
        available: c.models && !options.modelCatalog &&
          !resolveActiveDirectoryCatalog(options),
      };
    },
    load: options.load.models,
  });
  const fallbackAgents = createCatalogResource({
    connection: () => {
      const c = options.connection();
      return {
        key: c.key,
        connected: c.connected,
        available: c.agents && !resolveActiveDirectoryCatalog(options),
      };
    },
    load: options.load.agents,
  });
  const current: Pick<ComposerSelectionState, "connected" | "picker"> = {
    connected: false,
  };
  // Like createDrafts, owner data is invocation-current even when a framework
  // publishes its notification later. The factory stores only invalidation.
  const store = (options.factory ?? createState)({ revision: 0 });
  let alive = true, generation = 0, connection: ComposerConnection | undefined;
  let connectedLease: DirectoryCatalogLease | undefined;
  const activeViews = createActiveDirectoryViews(
    () => resolveActiveDirectoryCatalog(options),
    notify,
  );
  const currentModels = () =>
    activeViews.models ?? options.modelCatalog ?? fallbackModels;
  const currentAgents = () => activeViews.agents ?? fallbackAgents;
  const state: ComposerSelectionState = {
    get pending() {
      const directory = resolveActiveDirectoryCatalog(options)?.state;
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
      return currentAgents().state;
    },
    get models() {
      void store.state.revision;
      return currentModels().state;
    },
  };
  function notify() {
    if (!alive) return;
    store.update((value) => {
      value.revision++;
    });
  }
  let changed!: () => void;
  let invalidated = new Promise<void>((resolve) => {
    changed = resolve;
  });
  function notifyFallback() {
    if (!activeViews.lease) notify();
  }
  const stopAgents = fallbackAgents.subscribe(notifyFallback);
  let borrowedModels = options.modelCatalog;
  let stopModels = (borrowedModels ?? fallbackModels).subscribe(notifyFallback);
  function syncModels(): boolean {
    const next = options.modelCatalog;
    if (next === borrowedModels) return false;
    stopModels();
    borrowedModels = next;
    stopModels = (next ?? fallbackModels).subscribe(notifyFallback);
    return true;
  }
  const connect = (next = options.connection()) => {
    if (!alive) return;
    const modelsChanged = syncModels();
    syncTools();
    const lease = activeViews.sync();
    if (!alive) return;
    const hasSlotted = slottedSources().length > 0;
    const effective = {
      ...next,
      agents: hasSlotted ? false : next.agents,
      models: hasSlotted ? false : next.models,
    };
    if (
      !modelsChanged && connectedLease === lease && connection &&
      Object.is(effective.key, connection.key) &&
      effective.connected === connection.connected &&
      effective.agents === connection.agents &&
      effective.models === connection.models
    ) return;
    connectedLease = lease;
    connection = { ...effective };
    generation++;
    changed();
    invalidated = new Promise<void>((resolve) => {
      changed = resolve;
    });
    current.connected = effective.connected;
    notify();
    if (lease) return;
    fallbackAgents.connect({
      key: effective.key,
      connected: effective.connected,
      available: effective.agents,
    });
    fallbackModels.connect({
      key: effective.key,
      connected: effective.connected,
      available: effective.models && !borrowedModels,
    });
    borrowedModels?.connect();
  };
  const slottedSources = () => options.slottedModels?.() ?? [];
  const resolvedSlot = () => {
    const sources = slottedSources();
    if (!sources.length) return undefined;
    const explicit = options.draft().slot ?? options.activeSlot?.();
    if (explicit && sources.some((item) => item.slot === explicit)) {
      return explicit;
    }
    return sources[0]?.slot;
  };
  const activeSlottedCatalog = () => {
    const slot = resolvedSlot();
    return slot
      ? slottedSources().find((item) => item.slot === slot)
      : undefined;
  };
  const context = (): PromptSelectionContext => {
    const slotted = activeSlottedCatalog();
    return {
      context: options.context(),
      agents: state.agents.value ?? [],
      catalog: slotted?.catalog ?? state.models.value,
    };
  };
  const selection = (draft = options.draft()) =>
    effectiveSelection(draft, context());
  const agentPicker = () => picker(catalogChoices(state.agents) ?? []);
  const modelPicker = () => {
    const sources = slottedSources();
    if (sources.length) {
      const slot = resolvedSlot();
      const currentModel = selection().model.value;
      return picker(mergedModelGroups(
        sources,
        migrateModelPreferences(options.prefs.get()["models.favourite"]),
        migrateModelPreferences(options.prefs.get()["models.recent"]),
        { slot, model: currentModel },
      ));
    }
    return picker(modelGroups(
      catalogChoices(state.models),
      options.prefs.get()["models.favourite"],
      options.prefs.get()["models.recent"],
      selection().model.value,
    ));
  };
  const ready = async () => {
    while (alive) {
      connect();
      if (!state.connected) return;
      const at = generation;
      await Promise.race([
        Promise.all([currentAgents().settle(), currentModels().settle()]),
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
      activeViews.dispose();
      stopAgents();
      fallbackAgents.dispose();
      stopModels();
      fallbackModels.dispose();
      stopTools();
      generation++;
      changed();
    },
    ready,
    openPicker(kind, reason) {
      if (!alive) return;
      current.picker = { kind, reason };
      notify();
      if (kind === "mode") owner.openAgents();
      if (kind === "model" || kind === "effort") owner.openModels();
    },
    closePicker(kind) {
      if (alive && current.picker?.kind === kind) {
        current.picker = undefined;
        notify();
      }
    },
    openAgents() {
      connect();
      const target = currentAgents();
      if (alive && target.state.tag === "first-loading") {
        void target.settle().catch(() => {});
      }
    },
    openModels() {
      connect();
      const target = currentModels();
      // A complete publication is usable throughout its refresh. Only the
      // first publication needs consumer promotion; opening never joins I/O.
      if (alive && target.state.tag === "first-loading") {
        void target.settle().catch(() => {});
      }
    },
    refreshAgents() {
      connect();
      return activeViews.lease?.refresh("agents") ?? fallbackAgents.refresh();
    },
    refreshModels() {
      connect();
      return activeViews.lease?.refresh("models") ?? fallbackModels.refresh();
    },
    selection,
    agentPicker,
    modelPicker,
    catalogKnown: () =>
      slottedSources().length > 0 ||
      catalogChoices(state.models) !== undefined,
    activeSlotLabel: () => activeSlottedCatalog()?.label,
    selectedModelKey: () => {
      const sources = slottedSources();
      if (sources.length) {
        const slot = resolvedSlot();
        const model = selection().model.value;
        if (!slot) return undefined;
        return slottedModelKey(
          slot,
          model ?? { provider: slot, model: DEFAULT_MODEL_SENTINEL },
        );
      }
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
    pickSlottedModel(slot, model, defaultOffer) {
      if (!alive) return;
      const source = slottedSources().find((item) => item.slot === slot);
      const nextContext: PromptSelectionContext = {
        ...context(),
        catalog: source?.catalog,
      };
      options.change((draft) =>
        chooseSlot(draft, slot, defaultOffer ? undefined : model, nextContext)
      );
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
  let toolSource: ToolCompletionSource | undefined;
  let stoppedTools: (() => void) | undefined;
  let toolGeneration = 0;
  function stopTools() {
    toolGeneration++;
    stoppedTools?.();
    stoppedTools = undefined;
  }
  function syncTools() {
    const source = options.onToolCompleted;
    if (source === toolSource) return;
    stopTools();
    toolSource = source;
    switched.clear();
    const at = toolGeneration;
    stoppedTools = source?.((part) => {
      if (part.call.status !== "completed") return;
      const name = part.call.selectionIntent?.agent;
      if (!name || switched.has(part.id)) return;
      switched.add(part.id);
      // Use the manual intent, including the agent's configured choices.
      void ready().then(() => {
        if (alive && at === toolGeneration) owner.chooseAgent(name);
      });
    });
  }
  syncTools();
  return owner;
}
