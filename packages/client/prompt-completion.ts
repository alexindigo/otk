// SPDX-License-Identifier: LGPL-3.0-only
import type { CommandOption, PromptPart } from "@otk/protocol";
import type { Chip, Draft } from "./drafts.ts";
import { createState, type StateFactory } from "./state.ts";

export interface CompletionOption {
  id: string;
  label: string;
  description?: string;
  path?: string;
  canonicalPath?: string;
  directory?: boolean;
  part?: PromptPart;
  aliases?: string[];
  command?: CommandOption;
}
export interface PromptCompletion {
  start: number;
  end: number;
  query: string;
}
export interface PromptSource {
  revision?(): unknown;
  retain?(): (() => void) | undefined;
  trigger(input: string, caret: number): PromptCompletion | undefined;
  options(
    token: PromptCompletion,
    signal?: AbortSignal,
  ): Promise<CompletionOption[]>;
  select(
    token: PromptCompletion,
    option: CompletionOption,
    expand: boolean,
  ): void;
}
export interface CompletionInput {
  revisions?: unknown[];
  input: string;
  mode: Draft["mode"];
  caret: number;
  connected: boolean;
  chips: readonly Pick<Chip, "start" | "end">[];
}
export interface PromptCompletionState {
  readonly token: PromptCompletion | undefined;
  readonly options: CompletionOption[];
  readonly choice: number;
  readonly visible: boolean;
}
export interface PromptCompletionOwner {
  state: PromptCompletionState;
  subscribe(listener: (state: PromptCompletionState) => void): () => void;
  update(input: CompletionInput): Promise<void>;
  clear(): void;
  move(delta: number): void;
  choose(index: number, expand?: boolean): void;
  dispose(): void;
}

type ActiveCompletion = { token: PromptCompletion; source: PromptSource };
type CompletionSelection = { id: string; rank: number };

function sameCompletionQuery(
  current: ActiveCompletion | undefined,
  next: ActiveCompletion | undefined,
) {
  return !!current && !!next && current.source === next.source &&
    current.token.start === next.token.start &&
    current.token.query === next.token.query;
}

function reconcileCompletionSelection(
  options: CompletionOption[],
  selection?: CompletionSelection,
): CompletionSelection | undefined {
  if (!options.length) return selection;
  const matched = selection
    ? options.findIndex((option) => option.id === selection.id)
    : -1;
  const rank = matched < 0
    ? Math.min(selection?.rank ?? 0, options.length - 1)
    : matched;
  return { id: options[rank].id, rank };
}

/** Generic per-prompt completion lifetime. Sources own their feature-specific work. */
export function createPromptCompletion(config: {
  sources: readonly PromptSource[];
  fail(error: unknown): void;
  factory?: StateFactory;
}): PromptCompletionOwner {
  const store = (config.factory ?? createState)({ revision: 0 });
  let alive = true, generation = 0;
  let controller: AbortController | undefined;
  let completion: ActiveCompletion | undefined;
  let selection: CompletionSelection | undefined;
  let release: (() => void) | undefined;
  let previous: CompletionInput | undefined, dismissed = false;
  let options: CompletionOption[] = [];
  const state: PromptCompletionState = {
    get token() {
      void store.state.revision;
      return completion?.token;
    },
    get options() {
      void store.state.revision;
      return options;
    },
    get choice() {
      void store.state.revision;
      return options.length ? selection?.rank ?? 0 : 0;
    },
    get visible() {
      void store.state.revision;
      return !!completion && options.length > 0;
    },
  };
  const publish = () =>
    store.update((value) => {
      value.revision++;
    });
  const reset = () => {
    controller?.abort();
    controller = undefined;
    generation++;
    completion = undefined;
    release?.();
    release = undefined;
    options = [];
    selection = undefined;
    publish();
  };
  return {
    state,
    subscribe: (listener) => store.subscribe(() => listener(state)),
    async update(input) {
      if (!alive) return;
      if (
        previous?.input !== input.input || previous.caret !== input.caret ||
        previous.mode !== input.mode || previous.connected !== input.connected
      ) dismissed = false;
      previous = input;
      let found: typeof completion;
      if (
        !dismissed && input.connected && input.mode === "normal" &&
        !input.chips.some((chip) =>
          chip.start !== undefined && chip.end !== undefined &&
          input.caret >= chip.start && input.caret <= chip.end
        )
      ) {
        for (const source of config.sources) {
          const token = source.trigger(input.input, input.caret);
          if (token) {
            found = { source, token };
            break;
          }
        }
      }
      const revision = ++generation;
      controller?.abort();
      controller = new AbortController();
      if (completion?.source !== found?.source) {
        release?.();
        release = found?.source.retain?.();
      }
      const sameQuery = sameCompletionQuery(completion, found);
      completion = found;
      if (!sameQuery) {
        options = [];
        selection = undefined;
      }
      publish();
      if (!found || !alive || revision !== generation) return;
      try {
        const result = await found.source.options(
          found.token,
          controller.signal,
        );
        if (!alive || revision !== generation) return;
        selection = reconcileCompletionSelection(result, selection);
        options = result;
        publish();
      } catch (error) {
        if (alive && revision === generation) config.fail(error);
      }
    },
    clear() {
      if (alive) {
        dismissed = true;
        reset();
      }
    },
    move(delta) {
      if (!alive || !state.visible) return;
      const rank = ((state.choice + delta) % options.length + options.length) %
        options.length;
      selection = { id: options[rank].id, rank };
      publish();
    },
    choose(index, expand = false) {
      const current = completion, option = options[index];
      if (!alive || !current || !option) return;
      const revision = generation;
      current.source.select(current.token, option, expand);
      if (alive && revision === generation && (!expand || !option.directory)) {
        reset();
      }
    },
    dispose() {
      if (!alive) return;
      alive = false;
      reset();
    },
  };
}
