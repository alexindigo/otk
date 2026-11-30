// SPDX-License-Identifier: LGPL-3.0-only
import { randomID } from "@otk/protocol";
import { sendDiagnostic } from "./diagnostics.ts";
import type {
  DeliveryComposerInput,
  DeliveryVerdict,
} from "./session-actions.ts";
export interface PrimaryActionState<M = unknown> {
  readonly mode?: M;
  readonly label: string;
  readonly visible: true;
  readonly available: boolean;
  readonly pending: boolean;
  readonly reason?: string;
}
export interface PrimaryAction<T = void, M = unknown> {
  readonly state: PrimaryActionState<M>;
  subscribe(listener: () => void): () => void;
  /** Recheck live readiness after asynchronous preparation, during this intent. */
  permitted(): boolean;
  invoke(input: T): Promise<void>;
}
/** One availability and admission boundary, independent of DOM or framework.
 * The caller retains its existing captured submission/request lifetime. */
export function createPrimaryAction<T = void, M = undefined>(options: {
  label(): string;
  mode?(): M;
  unavailable(): string | undefined;
  pending?(): boolean;
  pendingReason: string | ((mode: M | undefined) => string);
  run(input: T, mode: M | undefined): void | Promise<void>;
}): PrimaryAction<T, M> {
  const running = new Set<M | undefined>();
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const owner: PrimaryAction<T, M> = {
    get state(): PrimaryActionState<M> {
      const mode = options.mode?.();
      const pending = running.has(mode) || !!options.pending?.();
      const reason = pending
        ? typeof options.pendingReason === "function"
          ? options.pendingReason(mode)
          : options.pendingReason
        : options.unavailable();
      return {
        ...(mode === undefined ? {} : { mode }),
        label: options.label(),
        visible: true,
        available: reason === undefined,
        pending,
        reason,
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    permitted: () => options.unavailable() === undefined,
    async invoke(input) {
      const state = owner.state;
      if (!state.available) return;
      running.add(state.mode);
      publish();
      try {
        const result = options.run(input, state.mode);
        if (result) await result;
      } finally {
        running.delete(state.mode);
        publish();
      }
    },
  };
  return owner;
}

export type ComposerMode = "send" | "stop";
export interface SessionActivity {
  unstarted: number;
  running: boolean;
  stopping?: boolean;
}
export function canStop(activity: SessionActivity): boolean {
  return activity.unstarted > 0 || activity.running;
}
function composerMode(
  facts: SessionActivity & { blank: boolean },
): ComposerMode {
  return facts.blank && (canStop(facts) || facts.stopping) ? "stop" : "send";
}
export function composerLabel(mode: ComposerMode): string {
  return mode === "stop" ? "Stop" : "Send";
}
/** Draft facts, not element existence, determine ordinary Send readiness. */
export type ComposerSource =
  | "enter"
  | "shortcut"
  | "button"
  | "interrupt"
  | "steer";
export interface ComposerFacts extends SessionActivity {
  active: boolean;
  suspended: boolean;
  connected: boolean;
  supported: boolean;
  stopSupported: boolean;
  content: boolean;
  chips: readonly {
    pending?: boolean;
    error?: unknown;
    validation?: "upload-size";
  }[];
  sending: boolean;
  /** False for draft modes whose submission is not a normal prompt. */
  normal?: boolean;
  /** Explicit local commands are input, not a native submission. */
  local?: boolean;
}
export interface ComposerVerdict {
  kind: "send" | "stop" | "none";
  available: boolean;
  reason?: string;
}

/** The same live facts decide the affordance and every activation. */
export function composerAction(
  facts: ComposerFacts,
  source: Exclude<ComposerSource, "steer">,
): ComposerVerdict {
  const mode = composerMode({
    ...facts,
    blank: !facts.content && !facts.chips.length,
  });
  const verdict = (kind: ComposerVerdict["kind"], reason?: string) => ({
    kind,
    available: reason === undefined,
    reason,
  });
  const blocked = !facts.active
    ? "Composer is no longer active"
    : facts.suspended
    ? "Answer the pending request first"
    : undefined;
  if (source === "interrupt" || mode === "stop") {
    if (source === "enter" || source === "shortcut") {
      return verdict("none", "Type a message to send");
    }
    return verdict(
      "stop",
      blocked ??
        (!facts.connected
          ? "Reconnect to stop"
          : !facts.stopSupported
          ? "Stopping is not supported here"
          : facts.stopping
          ? "Stopping"
          : !canStop(facts)
          ? "There is no response to stop"
          : undefined),
    );
  }

  const kind = facts.content || facts.chips.length ? "send" : "none";
  if (facts.local && !blocked) return verdict("send");
  return verdict(
    kind,
    blocked ??
      (!facts.connected
        ? kind === "send" ? "Reconnecting - message kept" : "Reconnect to send"
        : !facts.supported
        ? "Sending is not supported here"
        : facts.chips.some((chip) => chip.error || chip.validation)
        ? "Remove or retry the failed attachment"
        : facts.chips.some((chip) => chip.pending)
        ? "Waiting for attachment"
        : !facts.content
        ? "Write a message"
        : facts.sending
        ? "Previous message still sending"
        : undefined),
  );
}

export interface ComposerActionOwner {
  readonly state: PrimaryActionState<ComposerMode> & {
    sending: boolean;
    delivery?: DeliveryVerdict;
  };
  verdict(source: ComposerSource): ComposerVerdict;
  subscribe(listener: () => void): () => void;
  input(inserted: string | null): void;
  cancelEnter(): void;
  activate(source: ComposerSource): Promise<void>;
}

const APOSTROPHE_GUARD_MS = 750;
const ENTER_DELAY_MS = 250;
type ComposerClock = {
  now(): number;
  set(run: () => void, delay: number): unknown;
  clear(timer: unknown): void;
};

export function createComposerAction<T>(options: {
  facts(draft: T): Omit<ComposerFacts, "sending" | "local">;
  delivery?(input: DeliveryComposerInput): DeliveryVerdict;
  draft(): T;
  local?(draft: T): (() => Promise<void>) | undefined;
  prepare(): Promise<void>;
  send(draft: T, activation: string, source: ComposerSource): Promise<void>;
  stop(): Promise<void>;
  refuse(
    reason: string,
    source: ComposerSource,
    recheckAs: ComposerSource,
    admitted?: { activation: string },
  ): void;
  begin(): void;
  clock?: ComposerClock;
}): ComposerActionOwner {
  const clock: ComposerClock = options.clock ?? {
    now: () => performance.now(),
    set: (run, delay) => setTimeout(run, delay),
    clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  let lastApostrophe = -Infinity;
  let pendingEnter: (() => void) | undefined;
  const cancelEnter = () => pendingEnter?.();
  const waitForEnter = () =>
    new Promise<boolean>((resolve) => {
      const timer = clock.set(() => {
        pendingEnter = undefined;
        resolve(true);
      }, ENTER_DELAY_MS);
      pendingEnter = () => {
        clock.clear(timer);
        pendingEnter = undefined;
        resolve(false);
      };
    });
  let sending = false;
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const project = (source: ComposerSource, draft: T, current = false) => {
    const facts = options.facts(draft);
    const local = source === "interrupt" ? undefined : options.local?.(draft);
    const primary = composerAction({
      ...facts,
      sending: sending && !current,
      local: !!local,
    }, source === "steer" ? "button" : source);
    const mode: ComposerMode = primary.kind === "stop" ? "stop" : "send";
    const delivery = source === "steer" || source === "button"
      ? options.delivery?.({
        editable: facts.active && !facts.suspended,
        normal: facts.normal ?? true,
        primary: { ...primary, mode },
      })
      : undefined;
    const steer = delivery?.steer;
    const verdict: ComposerVerdict = source !== "steer"
      ? primary
      : steer?.available
      ? { kind: "send", available: true }
      : {
        kind: "none",
        available: false,
        reason: steer?.reason ?? "No active turn to steer",
      };
    return { verdict, mode, facts, local, delivery };
  };
  return {
    verdict: (source: ComposerSource) =>
      project(source, options.draft()).verdict,
    get state() {
      const { verdict, mode, facts, local, delivery } = project(
        "button",
        options.draft(),
      );
      return {
        ...verdict,
        mode,
        label: composerLabel(mode),
        visible: true as const,
        sending,
        delivery,
        pending: mode === "stop" ? !!facts.stopping : sending && !local,
      };
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    input(inserted) {
      if (inserted?.includes("'")) lastApostrophe = clock.now();
      cancelEnter();
    },
    cancelEnter,
    async activate(source: ComposerSource): Promise<void> {
      if (
        source === "enter" &&
        (pendingEnter || clock.now() - lastApostrophe < APOSTROPHE_GUARD_MS)
      ) return;
      if (source !== "enter") cancelEnter();
      let initial = project(source, options.draft());
      // Keep existing refusals immediate; only an available send can wait.
      if (source === "enter" && initial.verdict.available) {
        if (!await waitForEnter()) return;
        initial = project(source, options.draft());
      }
      const activation = randomID();
      sendDiagnostic("activation", { activation, state: source });
      const refuse = (reason: string, recheckAs = source, admitted = false) => {
        sendDiagnostic("refused", { activation, state: reason });
        options.refuse(
          reason,
          source,
          recheckAs,
          admitted ? { activation } : undefined,
        );
      };
      if (initial.verdict.reason) return refuse(initial.verdict.reason);
      if (initial.verdict.kind === "stop") {
        options.begin();
        return await options.stop();
      }
      if (initial.local) {
        options.begin();
        return await initial.local();
      }

      sending = true;
      try {
        options.begin();
        publish();
        await options.prepare();
        const draft = options.draft();
        // An attempt to send can never turn into Stop while preparing.
        const prepared = project("enter", draft, true);
        if (prepared.verdict.reason) {
          return refuse(prepared.verdict.reason, "enter", true);
        }
        if (prepared.local) return await prepared.local();
        sendDiagnostic("admitted", { activation });
        await options.send(draft, activation, source);
      } catch (cause) {
        sendDiagnostic("refused", { activation });
        throw cause;
      } finally {
        sending = false;
        publish();
      }
    },
  };
}
