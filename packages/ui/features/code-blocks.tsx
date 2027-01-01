// SPDX-License-Identifier: LGPL-3.0-only
import {
  codeCopyText,
  codeRunAvailability,
  codeRunText,
  type CommandHub,
  deliverTerminalText,
  runLabel,
  type SidecarConnection,
  TERMINAL_SEND_LABEL,
  terminalBoxFor,
  terminalMenuIntent,
  terminalPasteText,
  terminalRunAvailability,
} from "@otk/client";
import { copyText } from "../clipboard.ts";
import {
  CODE_CONTROLS,
  type ContentTarget,
  TEXT_SNIPPET,
} from "./content-target.ts";
import { solidState } from "../state/binding.ts";

const COPY_LABEL = "Copy";

function snippetText(target?: ContentTarget): string | undefined {
  return target?.snippet ?? (target?.code && codeCopyText(target.code));
}

export function registerCodeBlockCommands(
  commands: CommandHub,
  connection: (id: string) => SidecarConnection,
): () => void {
  const copy = commands.register({
    id: "code.copy",
    title: COPY_LABEL,
    description: "Text or code - copy the source to the clipboard.",
    category: "Transcript",
    arguments: { type: "object" },
    context: { kind: [TEXT_SNIPPET, CODE_CONTROLS] },
    enabled: (_context, target?: ContentTarget) =>
      snippetText(target) !== undefined,
    run: (_context, target: ContentTarget) =>
      copyText(snippetText(target)!, {
        actionLabel: COPY_LABEL,
        target: target.code ? "Code block" : "Text",
        recovery: `Select the ${
          target.code ? "code" : "text"
        } and press Ctrl+C (Cmd+C on macOS).`,
      }),
  });
  const box = (target: ContentTarget) =>
    target.sessionID
      ? terminalBoxFor(
        connection(target.sidecarId ?? "local"),
        target.sessionID,
        solidState,
      )
      : undefined;
  const run = commands.register({
    id: "code.run",
    title: TERMINAL_SEND_LABEL,
    description:
      "Shell block - send the commands to the terminal for review, or hold Option/Alt to run them.",
    category: "Transcript",
    arguments: { type: "object" },
    context: {
      kind: CODE_CONTROLS,
      order: 1,
      optionActivation: true,
      title: (_target: ContentTarget, context) =>
        terminalMenuIntent(context.optionHeld).label,
    },
    availability: (_context, target?: ContentTarget) => {
      if (!target?.code || codeRunText(target.code) === undefined) {
        return {
          available: false,
          hidden: true,
          reason: "This block is not a shell command",
        };
      }
      return codeRunAvailability({
        source: target.code,
        sessionID: target.sessionID,
        unavailable: box(target)?.unavailable,
      });
    },
    run: (context, target: ContentTarget) =>
      deliverTerminalText(
        box(target)!,
        codeRunText(target.code!)!,
        context.optionHeld,
      ),
  });
  const runText = commands.register({
    id: "transcript.run-text",
    title: TERMINAL_SEND_LABEL,
    description:
      "Text or code - send it to the terminal for review, or hold Option/Alt to run it.",
    category: "Transcript",
    arguments: { type: "object" },
    context: {
      kind: TEXT_SNIPPET,
      order: 1,
      optionActivation: true,
      showUnavailable: true,
      title: (target: ContentTarget, context) =>
        runLabel(
          terminalPasteText(snippetText(target) ?? ""),
          terminalMenuIntent(context.optionHeld).label,
        ),
    },
    availability: (_context, target?: ContentTarget) => {
      const text = snippetText(target);
      if (!target || text === undefined) {
        return { available: false, hidden: true, reason: "No text to send" };
      }
      const availability = {
        sessionID: target.sessionID,
        unavailable: box(target)?.unavailable,
      };
      if (!terminalPasteText(text).trim()) {
        return { available: false, reason: "There is no text to send" };
      }
      return target.code
        ? codeRunAvailability({ ...availability, source: target.code })
        : terminalRunAvailability(availability);
    },
    run: (context, target: ContentTarget) =>
      deliverTerminalText(
        box(target)!,
        snippetText(target)!,
        context.optionHeld,
      ),
  });
  return () => {
    runText();
    run();
    copy();
  };
}
