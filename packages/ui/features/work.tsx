// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActionControl,
  type CommandHub,
  type Selection,
  sessionKey,
} from "@otk/client";
import type { ShellLayout } from "@otk/protocol";
import { type CommandPorts, ownedCommand } from "../keyboard/context.tsx";
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import type { ShellWork } from "../state/shell.ts";

export type WorkOpenTarget = Selection & { turn: string; run?: string };
export const workOpenTarget = (
  selection: Selection,
  turn: string,
  run?: string,
): WorkOpenTarget => ({ ...selection, turn, run });

/** Only explicit reading intent pauses following; virtual reveal owns its own intent. */
export function workOpenAction(
  commands: CommandHub,
  target: WorkOpenTarget,
  onReveal: () => void,
): ActionControl {
  const control = commands.control("work.show", target, {
    target,
    unshown: "The Work log did not open.",
    recovery: "Try opening the Work log again.",
  });
  return {
    ...control,
    run: () => {
      if (control.availability().available) onReveal();
      return control.run();
    },
  };
}
const scopeOf = ({ sidecarId, sessionID }: Selection) =>
  sessionKey(sidecarId, sessionID);

export function registerWorkCommands(ports: CommandPorts, input: {
  work: ShellWork;
  panels: SurfaceRegistry<PanelDefinition>;
  selection(): Selection | undefined;
  ready(): boolean;
  layout(): ShellLayout;
  saveLayout(
    value: Partial<ShellLayout>,
    published?: () => void,
  ): Promise<unknown>;
  panelPresentation?(): "inline" | "sheet";
}): void {
  const current = (target?: Selection) => {
    const selected = input.selection();
    if (
      !selected || (target && scopeOf(selected) !== scopeOf(target)) ||
      !input.ready() ||
      !input.panels.available(() => true).some(({ id }) => id === "work")
    ) return;
    return input.work.read();
  };
  ownedCommand(ports, {
    id: "work.show",
    title: "Show in Work log",
    description: "Reply work - open this reply's work log in the right panel.",
    category: "Work log",
    arguments: {
      type: "object",
      properties: {
        sidecarId: { type: "string" },
        sessionID: { type: "string" },
        turn: { type: "string" },
        run: { type: "string", optional: true },
      },
    },
    enabled: (_, target: WorkOpenTarget) =>
      !!current(target)?.turns.includes(target.turn),
    async run(context, target: WorkOpenTarget) {
      if (!current(target) || !input.work.show(target)) return;
      const { rightView, rightCollapsed } = input.layout();
      if (rightView === "work" && !rightCollapsed) {
        context.published?.();
        return;
      }
      await input.saveLayout(
        { rightView: "work", rightCollapsed: false },
        context.published,
      );
    },
  });
  ownedCommand(ports, {
    id: "work.step",
    title: "Step between replies in Work log",
    description: "Reply work - show the work log for an adjacent reply.",
    category: "Work log",
    arguments: {
      type: "object",
      properties: { delta: { type: "number", enum: [-1, 1] } },
    },
    enabled: () => !!current()?.turns.length,
    run(context, { delta }: { delta: -1 | 1 }) {
      if (current() && input.work.step(delta)) context.published?.();
    },
  });
  ownedCommand(ports, {
    id: "work.reply",
    title: "Show reply",
    description: "Reply - jump back to this reply in the transcript.",
    category: "Work log",
    enabled: () => {
      const selection = current();
      return !!selection?.reply?.lastID;
    },
    run: async () => {
      const selection = current();
      const messageID = selection?.reply?.lastID;
      if (!messageID) return;
      const { rightView, rightCollapsed } = input.layout();
      let closing: Promise<unknown> | undefined;
      if (
        input.panelPresentation?.() === "sheet" && rightView === "work" &&
        !rightCollapsed
      ) {
        closing = ports.commands.run("layout.panel.toggle");
        const selected = input.selection();
        if (!selected || scopeOf(selected) !== selection.scope) {
          await closing;
          return;
        }
      }
      await Promise.all([
        closing,
        ports.commands.run("transcript.reveal", { messageID, replyOnly: true }),
      ]);
    },
  });
}
