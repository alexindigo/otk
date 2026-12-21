// SPDX-License-Identifier: LGPL-3.0-only
import type { Drafts } from "./drafts.ts";

/** Pending destruction cannot be interrupted; dirty input requires consent. */
export function dialogDismissal(
  input: { dirty: boolean; pending: boolean },
): "block" | "review" | "dismiss" {
  return input.pending ? "block" : input.dirty ? "review" : "dismiss";
}

/** Reuse the input decision when an action supplies its own consent presenter. */
export function permitDiscard<T extends boolean | Promise<boolean>>(
  dirty: boolean,
  confirm: () => T,
): true | T {
  return dialogDismissal({ dirty, pending: false }) === "dismiss" || confirm();
}

export interface ReleaseInput {
  /** Stored drafts survive ordinary navigation; destructive releases say otherwise. */
  draft: "kept" | "dropped";
  /** Live scope of the destructive operation; defaults to the current session. */
  keys?: () => readonly string[];
  message?: string;
}

interface DiscardConsent {
  /** Recheck immediately before starting the destructive operation. */
  current(): boolean;
  /** After success, discard only the captured versions that still match. */
  discard(): void;
}

export interface InputGuard {
  mark(owner: string, dirty: boolean, input?: string): void;
  retained(): { owner: string; value: string }[];
  dirty(owner: string): boolean;
  clear(): void;
  /** Commit kept custody for the selected deleted view before releasing it. */
  keepDeleted(): void;
  release(input?: ReleaseInput & { draft: "kept" }): true;
  release(
    input: ReleaseInput & { draft: "dropped" },
  ): Promise<false | DiscardConsent>;
  permit(owner: string, message: string): boolean | Promise<boolean>;
}
export interface InputRetention {
  /** These owners are authoritative even when their canonical input is empty. */
  owners: readonly string[];
  inputs: { owner: string; value: string }[];
  discard(): void;
}
/** Install the values before releasing source custody, all before publication. */
export type ParkDeletedInput = (
  inputs: readonly string[],
  release: () => void,
) => void;

export function createInputGuard(
  o: {
    drafts: Drafts;
    key(): string;
    confirm(message: string): boolean | Promise<boolean>;
    retain?(): boolean;
    /** Retained request drafts belong to their lifecycle, not mounted inputs. */
    retention?(): InputRetention | undefined;
    transferDeleted?(park: ParkDeletedInput): void;
  },
): InputGuard {
  const dirty = new Map<string, boolean>();
  const inputs = new Map<string, string>();
  const isDirty = (owner: string, retention = o.retention?.()) =>
    retention?.owners.includes(owner)
      ? retention.inputs.some((input) => input.owner === owner)
      : !!dirty.get(owner);
  const retained = () => {
    const retention = o.retention?.();
    const values = new Map(
      [...inputs].filter(([owner]) =>
        dirty.get(owner) && !retention?.owners.includes(owner)
      ),
    );
    for (const input of retention?.inputs ?? []) {
      values.set(input.owner, input.value);
    }
    return [...values].map(([owner, value]) => ({ owner, value }));
  };
  function release(input?: ReleaseInput & { draft: "kept" }): true;
  function release(
    input: ReleaseInput & { draft: "dropped" },
  ): Promise<false | DiscardConsent>;
  function release(
    input: ReleaseInput = { draft: "kept" },
  ): true | Promise<false | DiscardConsent> {
    if (input.draft === "kept") return true;
    // Read only what the pending mutation can actually remove. Neither consent
    // nor navigation consumes this captured draft; only committed deletion does.
    const key = o.key(), scope = input.keys ?? (() => [o.key()]);
    const keys = new Set(scope());
    const drafts = [...keys].map((key) => o.drafts.captureDiscard(key));
    const retention = keys.has(key) ? o.retention?.() : undefined;
    const losesDraft = drafts.some((draft) => draft.hasUnsent);
    const losesInput = keys.has(key) &&
      ([...dirty.keys()].some((owner) => isDirty(owner, retention)) ||
        !!retention?.inputs.length);
    return (async () => {
      if (
        (losesDraft || losesInput) && !await o.confirm(
          input.message ??
            "Discard your unsent input for the sessions being deleted?",
        )
      ) return false;
      return {
        current() {
          const latest = new Set(scope());
          return latest.size === keys.size &&
            [...latest].every((key) => keys.has(key)) &&
            drafts.every((draft) => draft.current());
        },
        discard() {
          retention?.discard();
          for (const draft of drafts) draft.discard();
        },
      };
    })();
  }
  return {
    mark(owner, value, input) {
      if (!value && dirty.get(owner) && o.retain?.()) return;
      dirty.set(owner, value);
      if (input !== undefined) inputs.set(owner, input);
      if (!value) inputs.delete(owner);
    },
    retained,
    dirty: (owner) => isDirty(owner),
    clear() {
      dirty.clear();
      inputs.clear();
    },
    keepDeleted() {
      const key = o.key();
      if (!key) return;
      if (o.transferDeleted) {
        o.transferDeleted((inputs, release) =>
          o.drafts.parkDeleted(key, inputs, release)
        );
      } else o.drafts.parkDeleted(key);
    },
    release,
    permit: (owner, message) =>
      permitDiscard(isDirty(owner), () => o.confirm(message)),
  };
}
