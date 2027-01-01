// SPDX-License-Identifier: LGPL-3.0-only
import { type PromptPart, randomID } from "@otk/protocol";
import type { CommandAvailability } from "./commands.ts";
import { sendDiagnostic } from "./diagnostics.ts";
import { retainedActionConnectionFeedback } from "./failures.ts";
import type {
  DeliveryComposerInput,
  DeliveryVerdict,
  StopMode,
} from "./session-actions.ts";
export interface PrimaryActionState<M = unknown> {
  readonly mode?: M;
  readonly label: string;
  readonly visible: true;
  readonly available: boolean;
  readonly pending: boolean;
  readonly reason?: string;
  /** A retained operation's progress, independent of activation availability. */
  readonly progress?: string;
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
export function composerSubmitMode(
  activity: SessionActivity,
  content: boolean,
): ComposerMode {
  return activity.stopping || canStop(activity) && !content ? "stop" : "send";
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
  /** False when the draft cannot enter the durable Prompt Ledger offline
   * (e.g. a pending draft session without a server ID, or a slash command). */
  ledgerAdmittable?: boolean;
  sendingUnavailable?: string;
  supported: boolean;
  stopSupported: boolean;
  content: boolean;
  chips: readonly {
    part?: PromptPart;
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

/** Normal prompts can enter the durable Prompt Ledger without waiting on live
 * transport or native harness readiness; shell/slash/draft sends still require
 * a connected session. */
export function canAdmitToPromptLedger(
  facts: Pick<ComposerFacts, "connected" | "ledgerAdmittable" | "normal">,
): boolean {
  return facts.connected ||
    (facts.ledgerAdmittable !== false && facts.normal !== false);
}

/** The same live facts decide the affordance and every activation. */
export function composerAction(
  facts: ComposerFacts,
  source: Exclude<ComposerSource, "steer">,
): ComposerVerdict {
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
  if (source === "interrupt") {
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
    blocked ?? facts.sendingUnavailable ??
      (!canAdmitToPromptLedger(facts)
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
    steerOffer: CommandAvailability;
    sendHint?: string;
  };
  verdict(source: ComposerSource): ComposerVerdict;
  subscribe(listener: () => void): () => void;
  input(inserted: string | null): void;
  cancelEnter(): void;
  activate(
    source: ComposerSource,
    options?: { stopMode?: StopMode },
  ): Promise<void>;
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
  progress?(): string | undefined;
  delivery?(input: DeliveryComposerInput): DeliveryVerdict;
  draft(): T;
  local?(draft: T): (() => Promise<void>) | undefined;
  prepare(): Promise<void>;
  send(
    draft: T,
    activation: string,
    delivery: "queue" | "steer",
  ): Promise<void>;
  stop(mode?: StopMode): Promise<void>;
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
    const sessionDelivery =
      !local && (source === "steer" || source === "button")
        ? options.delivery?.({
          editable: facts.active && !facts.suspended,
          normal: facts.normal ?? true,
          primary: { ...primary, mode },
        })
        : undefined;
    // Keep uploaded and recalled images out of the native running batch.
    const delivery: DeliveryVerdict | undefined =
      sessionDelivery?.steer.available &&
        facts.chips.some(({ part }) =>
          part?.kind === "file" &&
          (part.source === "upload" || part.source === "history") &&
          part.mime.startsWith("image/")
        )
        ? {
          ...sessionDelivery,
          steer: {
            ...sessionDelivery.steer,
            visible: false,
            available: false,
            hidden: true,
            reason: "Image attachments are queued after the running reply",
          },
        }
        : sessionDelivery;
    const steer = delivery?.steer;
    const verdict: ComposerVerdict = source !== "steer" || steer?.available
      ? primary
      : {
        kind: "none",
        available: false,
        reason: steer?.reason ?? "No active turn to steer",
      };
    const sendDelivery = source === "steer"
      ? "steer" as const
      : "queue" as const;
    return { verdict, facts, local, delivery, sendDelivery };
  };
  return {
    verdict: (source: ComposerSource) =>
      project(source, options.draft()).verdict,
    get state() {
      const { verdict, facts, local, delivery } = project(
        "button",
        options.draft(),
      );
      const steer = delivery?.steer;
      const steerOffer: CommandAvailability = steer?.available
        ? { available: true }
        : {
          available: false,
          hidden: true,
          reason: steer?.reason ?? "Steering is not available here",
        };
      const sendingHere = sending && !local;
      const progress = options.progress?.() ??
        (sendingHere && !facts.connected
          ? retainedActionConnectionFeedback().text
          : undefined);
      const pending = !!progress || sendingHere;
      if (composerSubmitMode(facts, facts.content) === "stop") {
        return {
          ...composerAction({ ...facts, sending }, "interrupt"),
          mode: "stop" as const,
          label: composerLabel("stop"),
          visible: true as const,
          sending,
          steerOffer,
          pending: pending || !!facts.stopping,
          progress,
        };
      }
      return {
        ...verdict,
        mode: "send" as const,
        label: composerLabel("send"),
        visible: true as const,
        sending,
        steerOffer,
        pending,
        progress,
        sendHint: delivery?.queueHint
          ? "Send - queued until the reply finishes"
          : undefined,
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
    async activate(
      source: ComposerSource,
      activationOptions?: { stopMode?: StopMode },
    ): Promise<void> {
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
        return await options.stop(activationOptions?.stopMode);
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
        const prepared = project(source, draft, true);
        if (prepared.verdict.reason) {
          return refuse(
            prepared.verdict.reason,
            source === "steer" ? "steer" : "enter",
            true,
          );
        }
        if (prepared.local) return await prepared.local();
        sendDiagnostic("admitted", { activation });
        await options.send(draft, activation, prepared.sendDelivery);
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
