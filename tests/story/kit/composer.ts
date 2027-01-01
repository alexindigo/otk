// SPDX-License-Identifier: LGPL-3.0-only
/** What the user writes in one page's composer and what became of it, read
 * from the client owners the view reads. Pass the page as a function, because
 * a reload replaces it. */
import { assert } from "@std/assert";
import {
  type ClientEnvironment,
  type ComposerActionOwner,
  type ComposerSource,
  type ComposerSubmitFeature,
  createComposerAction,
  type Draft,
  type DraftChange,
  effectiveSelection,
  hasDraftContent,
  type PromptSelection,
  type Selection,
  serialize,
  type SessionActions,
  sessionKey,
  type StopMode,
  submitComposerDraft,
} from "@otk/client";
import type { ClientPage } from "./client-page.ts";

export interface HeldPrompt {
  id: string;
  phase: string;
  text?: string;
}

export interface Composer {
  /** Replace the draft's text; returns the identity the draft will send as. */
  write(input: string): string;
  /** Press Send on the current draft. */
  send(): ReturnType<SessionActions["prompt"]>;
  /** Everything written for this session that the browser still holds. */
  held(): HeldPrompt[];
}

export function composer(page: () => ClientPage, target: Selection): Composer {
  const key = sessionKey(target.sidecarId, target.sessionID);
  return {
    write(input) {
      const { drafts } = page().client;
      drafts.writer(key)((draft) => ({ ...draft, input }));
      return drafts.prompts!.draft(key)!.messageID;
    },
    send() {
      const { actions, drafts, session } = page().client;
      assert(
        session.state.selection?.sidecarId === target.sidecarId &&
          session.state.selection.sessionID === target.sessionID,
        `the composer of ${key} is not on screen`,
      );
      const draft = drafts.current(key);
      return actions.prompt(
        [{ kind: "text", text: draft.input }],
        {},
        drafts.captureSend(key, draft),
      );
    },
    held: () =>
      (page().client.drafts.prompts?.snapshot() ?? []).flatMap((record) =>
        record.session === key
          ? [{
            id: record.messageID,
            phase: record.phase,
            text: "content" in record ? record.content.input : undefined,
          }]
          : []
      ),
  };
}

/** Manual clock adapter for `createComposerAction` from a client environment. */
export function composerClock(
  environment: Pick<ClientEnvironment, "now" | "setTimeout" | "clearTimeout">,
): NonNullable<Parameters<typeof createComposerAction>[0]["clock"]> {
  return {
    now: environment.now,
    set: (run, delay) => environment.setTimeout(run, delay),
    clear: (timer) =>
      environment.clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
}

export interface BoundComposerOptions {
  features?: readonly ComposerSubmitFeature[];
  local?(draft: Draft): (() => Promise<void>) | undefined;
  selection?(draft: Draft): PromptSelection;
  ledgerAdmittable?(draft: Draft): boolean;
  supported?(draft: Draft): boolean;
  stopSupported?(): boolean;
  prepare?(): Promise<void>;
  stop?(mode?: StopMode): Promise<void>;
  clock?: NonNullable<Parameters<typeof createComposerAction>[0]["clock"]>;
}

export interface BoundComposer {
  readonly action: ComposerActionOwner;
  readonly failures: unknown[];
  readonly refusals: { reason: string; source: ComposerSource }[];
  draft(): Draft;
  text(): string;
  write(input: string): string;
  edit(change: DraftChange): Draft;
  send(
    source?: ComposerSource,
    options?: { stopMode?: StopMode },
  ): Promise<void>;
  sendable(): boolean;
  held(): HeldPrompt[];
}

/** The composer's owners (`createComposerAction`, `submitComposerDraft`,
 * `drafts` and `actions`) bound to a page the way the session view binds them,
 * without a view. */
export function boundComposer(
  page: () => ClientPage,
  target: Selection,
  options: BoundComposerOptions = {},
): BoundComposer {
  const key = sessionKey(target.sidecarId, target.sessionID);
  const failures: unknown[] = [];
  const refusals: { reason: string; source: ComposerSource }[] = [];
  const draft = () => page().client.drafts.current(key);
  const features = options.features ?? [];
  const action = createComposerAction({
    draft,
    clock: options.clock,
    local: options.local,
    facts: (value) => {
      const { actions, sidecars } = page().client;
      const connected = sidecars.state.list.find(
        (server) => server.id === target.sidecarId,
      )?.status === "connected";
      return {
        active: true,
        suspended: false,
        connected,
        ledgerAdmittable: options.ledgerAdmittable?.(value) ?? true,
        supported: options.supported?.(value) ?? true,
        stopSupported: options.stopSupported?.() ?? true,
        content: hasDraftContent(value),
        normal: value.mode === "normal",
        chips: value.chips,
        ...actions.activity(target),
      };
    },
    prepare: options.prepare ?? (() => Promise.resolve()),
    send: (value, activation, delivery) => {
      const { actions, drafts } = page().client;
      return submitComposerDraft(
        {
          features,
          capture: (sent) => drafts.captureSend(key, sent),
          serialize,
          selection: options.selection ??
            ((draft) => effectiveSelection(draft, { agents: [] })),
          send: async (parts, _mode, selection, capture, mode) => {
            await actions.prompt(parts, selection, capture, mode, target);
          },
          fail: (cause) => void failures.push(cause),
        },
        value,
        activation,
        delivery,
      );
    },
    stop: options.stop ?? ((mode) => page().client.actions.stop(target, mode)),
    refuse: (reason, source) => void refusals.push({ reason, source }),
    begin: () => {},
  });
  return {
    action,
    failures,
    refusals,
    draft,
    text: () => draft().input,
    write(input) {
      const { drafts } = page().client;
      drafts.writer(key)((value) => ({ ...value, input }));
      return drafts.prompts?.draft(key)?.messageID ?? "";
    },
    edit: (change) => page().client.drafts.writer(key)(change),
    send: (source = "button", activationOptions) =>
      action.activate(source, activationOptions).catch((cause) =>
        void failures.push(cause)
      ),
    sendable: () => action.state.available,
    held: () =>
      (page().client.drafts.prompts?.snapshot() ?? []).flatMap((record) =>
        record.session === key
          ? [{
            id: record.messageID,
            phase: record.phase,
            text: "content" in record ? record.content.input : undefined,
          }]
          : []
      ),
  };
}
