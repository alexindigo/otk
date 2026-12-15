// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterCapabilities,
  ModelFact,
  PromptDeliveryFact,
  PromptPartInput,
  SelectionFact,
  SubmissionFact,
} from "@otk/contract";
import {
  callAction,
  refuseAction as unsupported,
  unknownAction,
} from "./client.ts";
import { sessionReadFact } from "./report-facts.ts";
import type { prompt } from "./prompt.ts";
import type { commands } from "./commands.ts";
import type { shell } from "./shell.ts";
import type { sessionActions } from "./session-actions.ts";
import type { restore, revert } from "./revert.ts";

export type NativePorts = {
  prompt: ReturnType<typeof prompt> & { delivery?: PromptDeliveryFact };
  commands: ReturnType<typeof commands>;
  shell: ReturnType<typeof shell>;
  sessionActions: ReturnType<typeof sessionActions>;
  revert: ReturnType<typeof revert>;
  restore: ReturnType<typeof restore>;
};
type PromptInput = Parameters<NativePorts["prompt"]["prompt"]>[0];
type PromptPart = PromptInput["parts"][number];
type PromptReceipt = Exclude<
  Awaited<ReturnType<NativePorts["prompt"]["prompt"]>>,
  { state: "blocked" } | undefined | void
>;

export function promptPart(input: PromptPartInput): PromptPart {
  const {
    kind,
    source,
    text,
    name,
    mime,
    dataBase64,
    path,
    label,
    range,
    uri,
    server,
    message,
    part,
    size,
    sidecarID,
    mention,
  } = input;
  if (kind === "text" && text !== undefined) {
    return { kind: "text", text, mention };
  }
  if (kind === "agent" && name !== undefined) {
    return { kind: "agent", name, mention };
  }
  if (kind === "file") {
    if (source === "path" && path !== undefined) {
      return { kind: "file", source: "path", path, label, mention, range };
    }
    if (
      source === "upload" && name !== undefined && mime !== undefined &&
      dataBase64 !== undefined
    ) {
      return {
        kind: "file",
        source: "upload",
        name,
        mime,
        dataBase64,
        mention,
      };
    }
    if (
      source === "resource" && name !== undefined && mime !== undefined &&
      uri !== undefined && server !== undefined
    ) {
      return {
        kind: "file",
        source: "resource",
        name,
        mime,
        uri,
        server,
        label,
        mention,
      };
    }
    if (
      source === "history" && name !== undefined && mime !== undefined &&
      size !== undefined && message !== undefined && part !== undefined
    ) {
      return {
        kind: "file",
        source: "history",
        name,
        mime,
        size,
        messageID: message,
        partID: part,
        sidecarID,
        mention,
      };
    }
  }
  return unsupported(
    "attachment",
    "The prompt or command contains an unsupported or incomplete part.",
  );
}

function modelFact(model: ModelFact) {
  return { provider: model.provider ?? "", model: model.model };
}

function selection(
  input?: SelectionFact,
  edits?: readonly string[],
): Pick<PromptInput, "agent" | "model" | "variant" | "selectionEdits"> {
  return {
    agent: input?.agent,
    model: input?.model && modelFact(input.model),
    variant: input?.variant,
    selectionEdits: edits?.map(function field(value) {
      return value === "agent" || value === "model" || value === "variant"
        ? value
        : unsupported("params", "Unknown selection field.");
    }),
  };
}

function receipt(correlation: string, value: PromptReceipt): SubmissionFact {
  const { messageID: message, ...facts } = value;
  return { ...facts, correlation, message };
}

export function contractActions(ports: NativePorts): AdapterCapabilities {
  return {
    "prompt.delivery": ports.prompt.delivery,
    prompt: {
      send: (input, call) =>
        callAction(call, async (operation) => {
          const { mode, delivery, correlation } = input;
          if (
            mode !== undefined && mode !== "normal" && mode !== "shell"
          ) unsupported("params", "Unknown prompt mode.");
          if (
            delivery !== undefined && delivery !== "queue" &&
            delivery !== "steer" && delivery !== "idle"
          ) unsupported("params", "Unknown prompt delivery mode.");
          const result = await ports.prompt.prompt({
            sessionID: input.id,
            messageID: correlation,
            mode: mode === "shell" ? "shell" : "normal",
            delivery: delivery === "queue"
              ? "queue"
              : delivery === "steer"
              ? "steer"
              : delivery === "idle"
              ? "idle"
              : undefined,
            parts: input.parts.map(promptPart),
            ...selection(input.selection, input.selectionEdits),
          }, operation);
          if (!result) return unknownAction("prompt.outcome-unknown");
          return result.state === "blocked"
            ? { state: "blocked", correlation, blocker: result.blocker }
            : receipt(correlation, result);
        }),
      abort: ({ id }, call) =>
        callAction(call, async (operation) => {
          await ports.prompt.abort(id, operation);
          return {};
        }),
      ...(ports.prompt.findSubmission && {
        async findSubmission({ id, correlation }, { signal }) {
          const value = await ports.prompt.findSubmission!(
            id,
            correlation,
            signal,
          );
          return value ? { receipt: receipt(correlation, value) } : {};
        },
      }),
      ...(ports.prompt.withdraw && {
        withdraw: ({ id, correlation }, call) =>
          callAction(call, (op) => ports.prompt.withdraw!(id, correlation, op)),
      }),
    },
    commands: {
      async list({ id }, { signal }) {
        return { items: await ports.commands.listCommands(id, signal) };
      },
      run: (input, call) =>
        callAction(call, async (op) => {
          const parts = input.parts?.map(function file(value) {
            const part = promptPart(value);
            return part.kind === "file" ? part : unsupported(
              "attachment",
              "A command attachment must be a file.",
            );
          });
          const value = await ports.commands.command({
            sessionID: input.id,
            messageID: input.correlation,
            command: input.command,
            arguments: input.arguments,
            skill: input.skill,
            parts,
            ...selection(input.selection, input.selectionEdits),
          }, op);
          return value?.state === "unconfirmed"
            ? { reason: value.reason }
            : { receipt: value && receipt(input.correlation, value) };
        }),
    },
    shell: {
      run: ({ id, correlation, command, selection: chosen }, call) =>
        callAction(call, async (op) => {
          const value = await ports.shell.shell({
            sessionID: id,
            messageID: correlation,
            command,
            ...selection(chosen),
          }, op);
          return value?.state === "unconfirmed"
            ? { reason: value.reason }
            : { receipt: value && receipt(correlation, value) };
        }),
    },
    "sessions.actions": {
      rename: ({ id, title }, call) =>
        callAction(
          call,
          async (op) => ({
            session: sessionReadFact(
              await ports.sessionActions.rename!(id, title, op),
            ),
          }),
        ),
      fork: ({ id, through }, call) =>
        callAction(
          call,
          async (op) => ({
            session: sessionReadFact(
              await ports.sessionActions.fork!(id, through, op),
            ),
          }),
        ),
      remove: ({ id }, call) =>
        callAction(call, async (op) => {
          await ports.sessionActions.remove(id, op);
          return {};
        }),
      compact: ({ id, model }, call) =>
        callAction(call, async (op) => {
          await ports.sessionActions.compact(id, modelFact(model), op);
          return {};
        }),
    },
    revert: {
      revert: ({ id, message }, call) =>
        callAction(
          call,
          async (op) => ({
            session: sessionReadFact(
              await ports.revert.revert(id, message, op),
            ),
          }),
        ),
    },
    restore: {
      restore: ({ id }, call) =>
        callAction(
          call,
          async (op) => ({
            session: sessionReadFact(await ports.restore.restore(id, op)),
          }),
        ),
    },
  };
}
