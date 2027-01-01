// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterCapabilities,
  Call,
  PromptPartInput,
  PromptSendInput,
  SelectionFact,
  SubmissionFact,
} from "@otk/contract";
import {
  type ActionOperation,
  callAction,
  callRead,
  refuse,
} from "./client.ts";
import type { commands } from "./commands.ts";
import { reportedSessionRead } from "./metadata.ts";
import { type V2Prompt, v2PromptDelivery } from "./prompt.ts";
import type { sessionActions } from "./session-actions.ts";
import { historyFact } from "./contract-reads.ts";
import { nativeSubmissionID } from "./submission-id.ts";

type PromptInput = Parameters<V2Prompt["prompt"]>[0];
type PromptPart = PromptInput["parts"][number];
type PromptReceipt = Exclude<
  Awaited<ReturnType<V2Prompt["prompt"]>>,
  { state: "blocked" }
>;
type CommandInput = Parameters<ReturnType<typeof commands>["command"]>[0];
type ContentSession = Parameters<typeof reportedSessionRead>[0];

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
      return { kind: "file", source: "path", path, label, range, mention };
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
  return refuse(
    "attachment",
    "This prompt or command contains an unsupported or incomplete part.",
  );
}

function selectionInput(
  selection?: SelectionFact,
  edits?: readonly string[],
): Pick<PromptInput, "agent" | "model" | "variant" | "selectionEdits"> {
  const model = selection?.model;
  if (model && !model.provider && (!edits || edits.includes("model"))) {
    refuse("params", "A provider is required to select a V2 model.");
  }
  return {
    agent: selection?.agent,
    model: model?.provider
      ? { provider: model.provider, model: model.model }
      : undefined,
    variant: selection?.variant,
    selectionEdits: edits?.map(function selectionField(value) {
      if (value === "agent" || value === "model" || value === "variant") {
        return value;
      }
      return refuse("params", "This selection field is not supported.");
    }),
  };
}

async function promptInput(input: PromptSendInput): Promise<PromptInput> {
  const { mode, delivery } = input;
  if (mode !== undefined && mode !== "normal") {
    refuse(
      "unsupported",
      "This prompt mode is not supported. Use the shell capability for shell commands.",
    );
  }
  if (
    delivery !== undefined && delivery !== "queue" && delivery !== "idle" &&
    delivery !== "steer"
  ) {
    refuse("unsupported", "This prompt delivery mode is not supported.");
  }
  return {
    sessionID: input.id,
    messageID: await nativeSubmissionID(input.correlation),
    mode: "normal",
    delivery: delivery as PromptInput["delivery"],
    parts: input.parts.map(promptPart),
    ...selectionInput(input.selection, input.selectionEdits),
  };
}

function commandFile(
  input: PromptPartInput,
): NonNullable<CommandInput["parts"]>[number] {
  const part = promptPart(input);
  if (part.kind !== "file") {
    return refuse("attachment", "Only file parts are supported on commands.");
  }
  return part;
}

export function submissionFact(
  correlation: string,
  { messageID, ...value }: PromptReceipt,
): SubmissionFact {
  return { correlation, message: messageID, ...value };
}

function actionSession(row: ContentSession) {
  const { revert } = row;
  return {
    session: {
      ...reportedSessionRead(row),
      ...(row.selection ? { selection: row.selection } : {}),
      ...(revert
        ? {
          revert: {
            ...revert,
            prompt: revert.prompt && historyFact(revert.prompt),
          },
        }
        : {}),
    },
  };
}

export function contractActions(
  actions: ReturnType<typeof sessionActions>,
  commandActions: ReturnType<typeof commands>,
  prompts: V2Prompt,
  submit: (
    input: PromptInput,
    operation?: ActionOperation,
  ) => ReturnType<V2Prompt["prompt"]>,
  terminate: (
    id: string,
    shellID: string,
    operation?: ActionOperation,
  ) => Promise<void>,
) {
  return {
    "sessions.actions": {
      rename: ({ id, title }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(await actions.sessionActions.rename(id, title, op)),
        ),
      remove: ({ id }, call) =>
        effectResult(call, (op) => actions.sessionActions.remove(id, op)),
      fork: ({ id, through }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(await actions.sessionActions.fork(id, through, op)),
        ),
      compact: ({ id, model }, call) =>
        effectResult(
          call,
          (op) => actions.sessionActions.compact(id, model, op),
        ),
      archive: ({ id, archived }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(
              await actions.sessionArchive.archive(id, archived, op),
            ),
        ),
    },
    "sessions.queue": {
      resume: ({ id }, call) =>
        callAction(call, (op) => prompts.resumeQueue(id, op)),
    },
    revert: {
      revert: ({ id, message }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(await actions.revert.revert(id, message, op)),
        ),
    },
    "revert.code": {
      revert: ({ id, message }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(await actions.revertCode.revert(id, message, op)),
        ),
    },
    restore: {
      restore: ({ id }, call) =>
        callAction(
          call,
          async (op) => actionSession(await actions.restore.restore(id, op)),
        ),
      settle: ({ id, after }, call) =>
        callAction(
          call,
          async (op) =>
            actionSession(await actions.restore.settle(id, after, op)),
        ),
    },
    shell: {
      run: ({ id, correlation, command }, call) =>
        callAction(call, async (op) => ({
          receipt: submissionFact(
            correlation,
            await actions.shell.shell({
              sessionID: id,
              messageID: await nativeSubmissionID(correlation),
              command,
            }, op),
          ),
        })),
    },
    "shell.terminate": {
      terminate: ({ id, shellID }, call) =>
        effectResult(call, (op) => terminate(id, shellID, op)),
    },
    commands: {
      list: ({ id }, call) =>
        callRead(
          call,
          async (signal) => ({
            items: await commandActions.listCommands(id, signal),
          }),
        ),
      run: (input, call) =>
        callAction(call, async (op) => {
          const {
            id,
            correlation,
            command,
            arguments: args,
            skill,
            parts,
            selection,
            selectionEdits,
          } = input;
          const result = await commandActions.command({
            sessionID: id,
            messageID: await nativeSubmissionID(correlation),
            command,
            arguments: args,
            skill,
            parts: parts?.map(commandFile),
            ...selectionInput(selection, selectionEdits),
          }, op);
          return result.state === "unconfirmed"
            ? { reason: result.reason }
            : { receipt: submissionFact(correlation, result) };
        }),
    },
    "prompt.delivery": v2PromptDelivery,
    prompt: {
      send: (input, call) =>
        callAction(call, async (op) => {
          const value = await submit(await promptInput(input), op);
          return value.state === "blocked"
            ? {
              state: value.state,
              correlation: input.correlation,
              blocker: value.blocker,
            }
            : submissionFact(input.correlation, value);
        }),
      abort: ({ id }, call) =>
        effectResult(call, (op) => prompts.abort(id, op)),
      findSubmission: ({ id, correlation }, call) =>
        callRead(call, async (signal) => {
          const value = await prompts.findSubmission(
            id,
            await nativeSubmissionID(correlation),
            signal,
          );
          return value ? { receipt: submissionFact(correlation, value) } : {};
        }),
      checkSubmission: ({ id, correlation }, call) =>
        callRead(call, async (signal) => {
          const value = await prompts.checkSubmission(
            id,
            await nativeSubmissionID(correlation),
            signal,
          );
          return value.state === "present"
            ? {
              state: value.state,
              receipt: submissionFact(correlation, value.receipt),
            }
            : value;
        }),
      withdraw: ({ id, correlation }, call) =>
        callAction(
          call,
          async (op) =>
            prompts.withdraw(id, await nativeSubmissionID(correlation), op),
        ),
    },
  } satisfies Pick<
    AdapterCapabilities,
    | "sessions.actions"
    | "sessions.queue"
    | "revert"
    | "revert.code"
    | "restore"
    | "shell"
    | "shell.terminate"
    | "commands"
    | "prompt"
    | "prompt.delivery"
  >;
}

function effectResult(
  call: Call,
  run: (operation: ActionOperation) => Promise<void>,
) {
  return callAction(call, async (operation) => {
    await run(operation);
    return {};
  });
}
