// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestAgeText } from "./format.ts";
import type { FailureTarget } from "@otk/protocol";
export interface NotificationLocation {
  readonly project: { readonly name: string; readonly color?: string };
  readonly task?: string;
  readonly session?: string;
}
export interface NoteSession {
  readonly sidecar: string;
  readonly session: string;
}
export interface NoteAction {
  readonly label: string;
  readonly description?: string;
  readonly command: string;
  readonly args?: unknown;
  readonly default?: boolean;
}
export interface Note {
  readonly id: string;
  readonly kind:
    | "done"
    | "permission"
    | "question"
    | "form"
    | "error"
    | "conflict"
    | "warning"
    | "info"
    | "server";
  readonly sessionRef?: NoteSession;
  /** App operations never use attention channel or viewed-session policy. */
  readonly operation?: Readonly<
    FailureTarget & {
      taskID?: string;
      pendingID?: string;
    }
  >;
  readonly lifetime?: "sticky" | "timed";
  readonly createdAt?: number;
  /** A delivery snapshot borrowed from the target's project and task owners. */
  readonly location?: NotificationLocation;
  readonly title: string;
  readonly body?: string;
  /** The linked record, not this notification, supplies disclosure. */
  readonly referenceOnly?: boolean;
  readonly context?: RequestAgeText;
  /** Native request identity, distinct from the replaceable root note ID. */
  readonly dismissalKey?: string;
  /** Feature-owned, structured-cloneable detail; channels may ignore it. */
  readonly detail?: unknown;
  /** Some deliveries remain until explicit dismissal, even while their target is viewed. */
  readonly dismissOnView?: boolean;
  /** Informational notes carrying user actions must not expire. */
  readonly actions: readonly NoteAction[];
  readonly dismissAction?: NoteAction;
}
/** A port belongs to this delivery, not just to a replaceable string key. */
export interface NoteDelivery {
  current(): boolean;
  currentNote(): boolean;
  dismiss(): void;
  invoke(action: NoteAction): Promise<void>;
  invokeDefault(): Promise<void>;
  unavailable(): void;
}
export interface NotificationChannel {
  readonly id: string;
  /** This channel can replace a live delivery without remounting its surface. */
  readonly updateInPlace?: boolean;
  available(): boolean;
  deliver(note: Note, delivery: NoteDelivery): void;
  retract(id: string): void;
}
export interface NotificationRoute {
  readonly channels: readonly string[];
  readonly fallback?: { readonly from: string; readonly to: string };
}
export type NotificationPolicy = (
  note: Note,
  available: (channel: string) => boolean,
  fresh: boolean,
  dismissed?: boolean,
) => NotificationRoute;
interface ActiveNote {
  note: Note;
  deliveries: Map<string, NoteDelivery>;
  dismissed: Set<string>;
}
/** Stable deduplication key for active failure notices (same operation/title,
 * target/project, and error code/message). Returns undefined for non-failures. */
export function activeFailureSignature(note: Note): string | undefined {
  if (note.kind !== "error" && note.kind !== "warning") return undefined;
  const detail = note.detail as
    | {
      kind?: string;
      value?: {
        action?: string;
        heading?: string;
        reason?: string;
        target?: { label?: string };
        value?: {
          code?: string;
          facts?: {
            action?: string;
            actionLabel?: string;
            reason?: string;
            target?: {
              sidecarId?: string;
              sessionID?: string;
              directory?: string;
              label?: string;
            };
          };
        };
      };
    }
    | undefined;
  const failure = detail?.kind === "failure" ? detail.value : undefined;
  const facts = failure?.value?.facts;
  const target = facts?.target ?? note.operation;
  const sidecar = target?.sidecarId ?? note.sessionRef?.sidecar ?? "";
  const session = target?.sessionID ?? note.sessionRef?.session ?? "";
  const directory = target?.directory ?? "";
  const targetLabel = target?.label ?? failure?.target?.label ??
    note.location?.project?.name ?? "";
  const code = failure?.value?.code ?? "";
  const reason = failure?.reason ?? facts?.reason ?? note.body ?? "";
  const action = facts?.action ?? facts?.actionLabel ?? failure?.action ?? "";
  return JSON.stringify([
    note.kind,
    note.title,
    action,
    sidecar,
    session,
    directory,
    targetLabel,
    code,
    reason,
  ]);
}
/** Empty registry: selected policy, channels and command invocation are injected. */
export class NotificationHub {
  #channels = new Map<string, NotificationChannel>();
  #notes = new Map<string, ActiveNote>();
  #dismissed = new Map<string, Map<string, Set<string>>>();
  constructor(
    readonly policy: NotificationPolicy,
    readonly run: (command: string, args?: unknown) => Promise<unknown>,
    readonly error: (error: unknown, note?: Note, action?: NoteAction) => void,
    readonly locate?: (
      target: NoteSession,
      operation?: Note["operation"],
    ) => NotificationLocation | undefined,
  ) {}
  registerChannel(channel: NotificationChannel): () => void {
    if (!channel.id || this.#channels.has(channel.id)) {
      throw new Error(`Duplicate or empty notification channel: ${channel.id}`);
    }
    this.#channels.set(channel.id, channel);
    return () => {
      if (this.#channels.get(channel.id) !== channel) return;
      this.retractChannel(channel.id);
      this.#channels.delete(channel.id);
    };
  }
  available(id: string): boolean {
    return this.#channels.get(id)?.available() ?? false;
  }
  current(note: Note): boolean {
    return this.#notes.get(note.id)?.note === note;
  }
  #activeDuplicate(
    input: Note,
    location?: NotificationLocation,
  ): ActiveNote | undefined {
    if (input.id.startsWith("notice/")) return undefined;
    const signature = activeFailureSignature(
      location ? { ...input, location } : input,
    );
    if (!signature) return undefined;
    for (const active of this.#notes.values()) {
      if (
        active.note.id === input.id ||
        active.note.id.startsWith("notice/") ||
        !active.deliveries.size
      ) continue;
      if (activeFailureSignature(active.note) === signature) return active;
    }
    return undefined;
  }
  publish(input: Note): Note {
    const location = input.location ??
      (input.sessionRef && this.locate?.(input.sessionRef, input.operation));
    // Coalesce identical active failure notices into the existing active slot
    // so repeated failures update in place instead of flooding the stack.
    const duplicate = this.#activeDuplicate(input, location);
    if (duplicate) {
      return this.#publish(
        { ...input, id: duplicate.note.id },
        false,
        undefined,
        duplicate,
      );
    }
    // A new episode can occupy the same presentation slot. Keep the channel
    // mounted without inheriting the previous episode's dismissal or actions.
    const previous = input.dismissalKey ? this.#notes.get(input.id) : undefined;
    return this.#publish(input, true, undefined, previous);
  }
  #publish(
    input: Note,
    fresh: boolean,
    dismissed?: ReadonlySet<string>,
    previous?: ActiveNote,
  ): Note {
    if (!previous) this.retract(input.id);
    const location = input.location ??
      (input.sessionRef && this.locate?.(input.sessionRef, input.operation));
    const note: Note = Object.freeze({
      ...input,
      createdAt: input.createdAt ?? Date.now(),
      operation: input.operation && Object.freeze({ ...input.operation }),
      detail: input.detail === undefined
        ? undefined
        : structuredClone(input.detail),
      sessionRef: input.sessionRef && Object.freeze({ ...input.sessionRef }),
      ...(location &&
        {
          location: Object.freeze({
            ...location,
            project: Object.freeze({ ...location.project }),
          }),
        }),
      actions: Object.freeze(input.actions.map((action) =>
        Object.freeze({
          ...action,
          args: action.args === undefined
            ? undefined
            : structuredClone(action.args),
        })
      )),
    });
    const active: ActiveNote = {
      note,
      deliveries: new Map(),
      dismissed: new Set(
        dismissed ??
          (input.dismissalKey
            ? this.#dismissed.get(input.id)?.get(input.dismissalKey)
            : []),
      ),
    };
    this.#notes.set(note.id, active);
    const preserved = [];
    if (previous) {
      for (const id of previous.deliveries.keys()) {
        const channel = this.#channels.get(id);
        if (channel?.updateInPlace) preserved.push(channel);
        else channel?.retract(note.id);
      }
    }
    this.#route(active, fresh);
    for (const channel of preserved) {
      if (!active.deliveries.has(channel.id)) channel.retract(note.id);
    }
    return note;
  }
  replace(previous: Note, input: Note): Note | undefined {
    const active = this.#notes.get(previous.id);
    return active?.note === previous
      ? this.#publish(
        input,
        false,
        previous.id === input.id && previous.dismissalKey === input.dismissalKey
          ? active.dismissed
          : undefined,
        input.id === previous.id && input.dismissalKey === previous.dismissalKey
          ? active
          : undefined,
      )
      : undefined;
  }
  retract(id: string): void {
    const active = this.#notes.get(id);
    if (!active) return;
    this.#notes.delete(id);
    for (const id of [...active.deliveries.keys()]) this.#dismiss(active, id);
  }
  retractChannel(id: string): void {
    for (const active of this.#notes.values()) this.#dismiss(active, id);
  }
  viewed(sidecar: string, session: string): void {
    for (const active of this.#notes.values()) {
      const ref = active.note.sessionRef;
      if (
        active.note.dismissOnView !== false && ref?.sidecar === sidecar &&
        ref.session === session
      ) {
        this.retract(active.note.id);
      }
    }
  }
  removeSidecar(sidecar: string, preserve?: (note: Note) => boolean): void {
    for (const active of this.#notes.values()) {
      if (
        (active.note.sessionRef?.sidecar === sidecar ||
          active.note.operation?.sidecarId === sidecar) &&
        !preserve?.(active.note)
      ) {
        this.retract(active.note.id);
      }
    }
  }
  /** Re-evaluate persistent presentation only; never replay sound on focus/prefs. */
  refresh(): void {
    for (const active of this.#notes.values()) this.#route(active, false);
  }
  stop(): void {
    for (const id of [...this.#notes.keys()]) this.retract(id);
    this.#dismissed.clear();
  }
  #dismiss(active: ActiveNote, id: string): void {
    if (!active.deliveries.delete(id)) return;
    this.#channels.get(id)?.retract(active.note.id);
    if (
      !active.note.sessionRef && !active.deliveries.size &&
      this.#notes.get(active.note.id) === active
    ) {
      this.#notes.delete(active.note.id);
    }
  }
  #route(active: ActiveNote, fresh: boolean): void {
    const route = this.policy(
      active.note,
      (id) => this.available(id),
      fresh,
      active.dismissed.size > 0,
    );
    for (const id of [...active.deliveries.keys()]) {
      if (!route.channels.includes(id)) this.#dismiss(active, id);
    }
    for (const id of route.channels) this.#deliver(active, id, route);
  }
  #deliver(active: ActiveNote, id: string, route: NotificationRoute): void {
    if (active.deliveries.has(id) || active.dismissed.has(id)) return;
    const channel = this.#channels.get(id);
    const fallback = () => {
      if (route.fallback?.from === id) {
        this.#deliver(active, route.fallback.to, { channels: [] });
      }
    };
    if (!channel?.available()) return fallback();
    const currentNote = () =>
      this.#notes.get(active.note.id) === active &&
      this.#channels.get(id) === channel;
    const current = () =>
      currentNote() &&
      active.deliveries.get(id) === delivery;
    const invoke = async (action: NoteAction, detached = false) => {
      if (
        !(detached ? currentNote() : current()) ||
        !active.note.actions.includes(action)
      ) return;
      try {
        await this.run(action.command, action.args);
      } catch (error) {
        this.error(error, active.note, action);
      }
      // Selection/resolution, not a click or a resolved promise, owns attention.
    };
    const delivery: NoteDelivery = {
      current,
      currentNote,
      dismiss: () => {
        if (current()) {
          active.dismissed.add(id);
          if (active.note.dismissalKey) {
            const requests = this.#dismissed.get(active.note.id) ??
              new Map<string, Set<string>>();
            const channels = requests.get(active.note.dismissalKey) ??
              new Set<string>();
            channels.add(id);
            requests.set(active.note.dismissalKey, channels);
            this.#dismissed.set(active.note.id, requests);
          }
          this.#dismiss(active, id);
          const action = active.note.dismissAction;
          if (action) {
            void Promise.resolve(this.run(action.command, action.args)).catch((
              cause,
            ) => this.error(cause, active.note, action));
          }
        }
      },
      invoke: (action) => invoke(action),
      invokeDefault: async () => {
        const action = active.note.actions.find((action) => action.default);
        if (action) await invoke(action, true);
      },
      unavailable: () => {
        if (!current()) return;
        this.#dismiss(active, id);
        fallback();
      },
    };
    active.deliveries.set(id, delivery);
    try {
      channel.deliver(active.note, delivery);
    } catch {
      delivery.unavailable();
    }
  }
}
