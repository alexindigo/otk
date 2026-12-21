// SPDX-License-Identifier: LGPL-3.0-only
import { reportDiagnostic } from "./diagnostics.ts";
import { createState } from "./state.ts";

export const TEXT_SIZES = Object.freeze(
  ["90", "100", "110", "125", "150"] as const,
);
export type TextSize = typeof TEXT_SIZES[number];
export const BROWSER_TEXT_SIZE_KEY = "otk.textSize";
const DEFAULT_SIZE: TextSize = "100";

export interface BrowserTextSize {
  readonly value: TextSize;
  subscribe(listener: (value: TextSize) => void): () => void;
  set(value: TextSize): void;
  watch(host: Window): () => void;
}

function valid(value: unknown): value is TextSize {
  return TEXT_SIZES.some((size) => size === value);
}

/** One synchronous owner for the browser's size and its session fallback. */
export function createTextSize(options: {
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  legacySeed?: unknown;
  diagnostic?: (error: unknown) => void;
}): BrowserTextSize {
  let storage = options.storage;
  const diagnostic = options.diagnostic ?? ((error) => console.warn(error));
  const unavailable = (cause?: unknown) => {
    storage = null;
    reportDiagnostic(
      diagnostic,
      new Error(
        "Browser storage is unavailable; Text size only applies to this page until reload.",
        { cause },
      ),
    );
  };
  let initial: TextSize = DEFAULT_SIZE;
  try {
    if (!storage) unavailable();
    else {
      const saved = storage.getItem(BROWSER_TEXT_SIZE_KEY);
      if (valid(saved)) initial = saved;
      else {
        const seed = saved === null && valid(options.legacySeed)
          ? options.legacySeed
          : DEFAULT_SIZE;
        storage.setItem(BROWSER_TEXT_SIZE_KEY, seed);
        initial = seed;
      }
    }
  } catch (cause) {
    unavailable(cause);
  }
  const { state, update, subscribe } = createState({ value: initial });
  const apply = (value: TextSize) => {
    if (value !== state.value) update((draft) => draft.value = value);
  };
  return {
    get value(): TextSize {
      return state.value;
    },
    subscribe(listener: (value: TextSize) => void) {
      return subscribe(({ value }) => listener(value));
    },
    set(value: TextSize): void {
      if (!valid(value) || value === state.value) return;
      try {
        storage?.setItem(BROWSER_TEXT_SIZE_KEY, value);
      } catch (cause) {
        unavailable(cause);
      }
      apply(value);
    },
    /** Storage events come from other tabs sharing this origin's storage. */
    watch(host: Window): () => void {
      const changed = (event: StorageEvent) => {
        if (!storage || event.storageArea !== storage) return;
        if (event.key !== BROWSER_TEXT_SIZE_KEY && event.key !== null) return;
        // Another tab can have saved again before this event was delivered.
        try {
          const current = storage.getItem(BROWSER_TEXT_SIZE_KEY);
          apply(valid(current) ? current : DEFAULT_SIZE);
        } catch (cause) {
          unavailable(cause);
        }
      };
      host.addEventListener("storage", changed);
      return () => host.removeEventListener("storage", changed);
    },
  };
}
