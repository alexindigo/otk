// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CommandContext,
  CommandHub,
  PendingCreationTarget,
  Selection,
  SessionOpenResult,
} from "@otk/client";
import type { SessionContextTarget } from "../../features/session-context.ts";
import type { Keymap } from "../../keyboard/keys.ts";

export function bindNewSessionShortcut(keymap: Keymap): () => void {
  return keymap.bind({
    id: "session.new",
    command: "session.new",
    key: "",
    inPrompt: true,
  });
}

/** Navigation feature owns the command contracts; the consumer owns the guards. */
export function registerSessionCommands(commands: CommandHub, actions: {
  available(input?: { sidecarId: string; directory: string }): boolean;
  create(input?: { sidecarId: string; directory: string }): Promise<void>;
  open(
    input: Selection,
    published?: () => void,
  ): void | SessionOpenResult | Promise<SessionOpenResult>;
  pending?: {
    canOpen(target?: PendingCreationTarget): boolean;
    open(target: PendingCreationTarget): boolean;
  };
  child(
    id: string,
    published?: () => void,
  ): SessionOpenResult | Promise<SessionOpenResult>;
  older(): Promise<void>;
  retry(): Promise<void>;
}): () => void {
  const releases = [
    commands.register({
      id: "session.new",
      title: "New session",
      category: "Session",
      name: "new",
      arguments: { type: "object", optional: true, rest: "draft" },
      context: {
        kind: ["app", "panel", "project"],
        order: -10,
        items: (
          input?: {
            sidecarId: string;
            directory: string;
            discovered?: boolean;
          },
        ) =>
          input?.discovered === false
            ? []
            : [{ key: "new", title: "New session", args: input }],
      },
      enabled: (_ctx, input?: { sidecarId: string; directory: string }) =>
        actions.available(input?.sidecarId ? input : undefined),
      run: (_ctx, input?: { sidecarId: string; directory: string }) =>
        actions.create(input?.sidecarId ? input : undefined),
    }),
    commands.register({
      id: "session.open",
      title: "Open session",
      description: "Session - open this conversation.",
      category: "Session",
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          sessionID: { type: "string" },
        },
      },
      run: (context, input: Selection) =>
        actions.open(input, context.published),
    }),
    commands.register({
      id: "session.child",
      title: "Open helper",
      description: "Opens the helper's session.",
      category: "Session",
      arguments: { type: "string" },
      // An Open offer for the session on screen is not a transition.
      availability: (context, id?: string) =>
        context.viewing !== false && context.session === id
          ? { available: false, reason: "Already open", hidden: true }
          : { available: true },
      run: (context, id: string) => actions.child(id, context.published),
    }),
    commands.register({
      id: "session.older",
      title: "Load older messages",
      description:
        "Earlier messages - load the previous page of this conversation.",
      category: "Session",
      enabled: (context) => !!context.session,
      run: actions.older,
    }),
    commands.register({
      id: "session.retry",
      title: "Retry messages",
      category: "Session",
      enabled: (context) => !!context.session,
      run: actions.retry,
    }),
  ];
  const { pending } = actions;
  if (pending) {
    releases.push(commands.register({
      id: "session.open-pending",
      title: "Open new session",
      description: "New session - return to the pending session.",
      category: "Session",
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          creationKey: { type: "string" },
          pendingID: { type: "string" },
        },
      },
      enabled: (_ctx, target?: PendingCreationTarget) =>
        pending.canOpen(target),
      run: (_ctx, target: PendingCreationTarget) => pending.open(target),
    }));
  }
  return () => releases.forEach((release) => release());
}

/** Context choices describe state transitions; ordinary control re-selection
 * remains available through the same command owners. */
export function registerSessionTargetCommands(commands: CommandHub, actions: {
  current(): Selection | undefined;
  exists(target: Selection): boolean;
  connected(target: Selection): boolean;
  open(
    target: Selection,
    published?: () => void,
  ): SessionOpenResult | Promise<SessionOpenResult>;
  close(target?: Selection): Promise<boolean>;
  closeNested(target: Selection): Promise<boolean>;
  hasNested(target: Selection): boolean;
  eligible?(target: Selection): { live: boolean; close: boolean };
}): () => void {
  const shown = (
    target: Selection,
    context: CommandContext = commands.context(),
  ) => {
    const current = actions.current();
    return context.viewing !== false &&
      current?.sidecarId === target.sidecarId &&
      current?.sessionID === target.sessionID;
  };
  const releases = [
    commands.register({
      id: "session.open-target",
      title: "Open session",
      description: "Session - open this conversation.",
      category: "Session",
      arguments: {
        type: "object",
        properties: {
          sidecarId: { type: "string" },
          sessionID: { type: "string" },
        },
      },
      context: {
        kind: "session",
        items: (target?: Selection) =>
          !target || shown(target) || actions.eligible?.(target).live === false
            ? []
            : [{ key: "open", title: "Open", args: target }],
        order: 0,
      },
      availability: (context, target?: Selection) =>
        !target || !actions.exists(target)
          ? { available: false, reason: "Session unavailable" }
          : context.transition && shown(target, context)
          ? { available: false, reason: "Already open", hidden: true }
          : { available: true },
      run: (context, target: Selection) =>
        actions.open(target, context.published),
    }),
    commands.register({
      id: "session.close",
      arguments: { type: "object", optional: true },
      title: "Close session",
      category: "Session",
      context: {
        kind: "session",
        order: 50,
        items: (target?: Selection) =>
          target
            ? [{ key: "close", title: "Close session", args: target }]
            : [],
      },
      enabled: (_ctx, input?: Selection) => {
        const target = input ?? actions.current();
        return !!target && actions.exists(target) &&
          actions.connected(target) &&
          actions.eligible?.(target).close !== false;
      },
      run: (_ctx, target?: Selection) => actions.close(target),
    }),
    commands.register({
      id: "session.close-nested",
      arguments: { type: "object" },
      title: "Close All Nested Sessions",
      description:
        "Nested sessions - close their open views and keep their conversations and drafts.",
      category: "Session",
      context: { kind: "session", order: 51 },
      availability: (_ctx, target?: SessionContextTarget) =>
        target?.origin === "row" && actions.exists(target) &&
          actions.connected(target) && actions.hasNested(target)
          ? { available: true }
          : { available: false, reason: "No nested sessions", hidden: true },
      run: (_ctx, target: SessionContextTarget) => actions.closeNested(target),
    }),
  ];
  return () => releases.forEach((release) => release());
}
