// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import { HarnessError } from "@otk/harness";
import { ascendingID, localPromptDelivery } from "@otk/protocol";
import type * as Legacy from "@otk/protocol";

/** G11: an unknown optional field is absent from converted data. */
export function omitUndefined<T>(
  value: T,
  options?: { preserveIdentity: true },
): T {
  if (Array.isArray(value)) {
    const items = value.map(function normalize(item) {
      return omitUndefined(item, options);
    });
    return options && items.every(function unchanged(item, index) {
        return Object.is(item, value[index]);
      })
      ? value
      : items as T;
  }
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const fields: [string, unknown][] = [];
  let changed = false;
  for (const [key, field] of Object.entries(value)) {
    if (field === undefined) {
      changed = true;
    } else {
      const normalized = omitUndefined(field, options);
      changed ||= !Object.is(field, normalized);
      fields.push([key, normalized]);
    }
  }
  if (options && !changed) return value;
  return Object.fromEntries(fields) as T;
}

export function directoryWorkspace(path: string): Contract.WorkspaceFact {
  return { kind: "directory", path };
}

/** Native prompt, command and shell submissions share the message address. */
export function submissionCorrelation(messageID?: string): string {
  return messageID ?? ascendingID("msg");
}

export function promptPartInput(
  part: Legacy.PromptPart,
): Contract.PromptPartInput {
  if (part.kind === "file" && part.source === "history") {
    const { messageID: message, partID, ...file } = part;
    return { ...file, message, part: partID };
  }
  return part;
}

export function commandInput(
  input: Legacy.CommandInput,
): Contract.CommandsRunInput {
  return omitUndefined({
    id: input.sessionID as Contract.SessionID,
    correlation: submissionCorrelation(input.messageID),
    command: input.command,
    arguments: input.arguments,
    skill: input.skill,
    selection: {
      agent: input.agent,
      model: input.model,
      variant: input.variant,
    },
    selectionEdits: input.selectionEdits,
    parts: input.parts?.map(promptPartInput),
  });
}

export function commandOption(
  value: Contract.CommandOptionFact,
): Legacy.CommandOption {
  const source: string | undefined = value.source;
  return omitUndefined({
    name: value.name,
    skillID: value.skillID,
    description: value.description,
    aliases: [...value.aliases ?? []],
    source: source === "server" || source === "mcp" || source === "skill" ||
        source === "builtin"
      ? source
      : "unknown",
    action: value.action,
    priority: value.priority,
    unavailable: value.unavailable,
    skillConflict: value.skillConflict,
  });
}

export function shellInput(input: Legacy.ShellInput): Contract.ShellRunInput {
  return omitUndefined({
    id: input.sessionID as Contract.SessionID,
    correlation: submissionCorrelation(input.messageID),
    command: input.command,
    selection: { agent: input.agent, model: input.model },
  });
}

function knownAhead(
  value: string,
): value is "notification" | "prompt" | "control" {
  return value === "notification" || value === "prompt" || value === "control";
}

export function submissionReceipt(
  receipt?: Contract.SubmissionFact,
): Legacy.PromptReceipt | undefined {
  if (!receipt) return;
  const { state, delivery, ahead } = receipt;
  if (state !== "accepted" && state !== "queued" && state !== "started") return;
  return omitUndefined({
    messageID: receipt.message ?? receipt.correlation,
    state: state as Legacy.PromptReceipt["state"],
    delivery: delivery === "queue" || delivery === "steer"
      ? delivery as Legacy.PromptDelivery
      : undefined,
    ahead: ahead?.every(knownAhead) ? ahead : undefined,
  });
}

export function submissionResult(
  result: Contract.CommandsRunResult | Contract.ShellRunResult,
): Legacy.SubmissionReceipt {
  return submissionReceipt(result.receipt) ?? {
    state: "unconfirmed",
    reason: result.reason ?? "The adapter could not confirm submission.",
  };
}

export function promptEvidence(
  { state, receipt }: Contract.PromptCheckSubmissionResult,
): Legacy.PromptEvidence {
  if (state === "present") {
    const found = submissionReceipt(receipt);
    if (found) return { state: "present", receipt: found };
  }
  if (state === "absent") return { state: "absent" };
  if (state === "unsupported") return { state: "unsupported" };
  return { state: "unavailable" };
}

export function withdrawReceipt(
  { state }: Contract.PromptWithdrawResult,
): Legacy.WithdrawReceipt {
  if (state === "withdrawn") return { state: "withdrawn" };
  if (state === "started") return { state: "started" };
  if (state === "absent") return { state: "absent" };
  return { state: "unconfirmed" };
}

export function promptDelivery(
  fact: Contract.PromptDeliveryFact,
): Legacy.PromptDeliveryCapability {
  const { queue, steer, recall, interruptScope, commandIdentity, shellPrompt } =
    fact;
  return {
    queue: queue === "native" ? "native" : localPromptDelivery.queue,
    steer: steer ?? localPromptDelivery.steer,
    recall: recall === "native-pending"
      ? "native-pending"
      : localPromptDelivery.recall,
    interruptScope: interruptScope === "session-and-attached-work"
      ? "session-and-attached-work"
      : interruptScope === "session-and-task-jobs"
      ? "session-and-task-jobs"
      : localPromptDelivery.interruptScope,
    commandIdentity: commandIdentity ?? localPromptDelivery.commandIdentity,
    shellPrompt: shellPrompt ?? localPromptDelivery.shellPrompt,
  };
}

export function attachmentReference(
  { messageID, partID }: Legacy.HistoryAttachmentRef,
): Contract.AttachmentReference {
  return { message: messageID, part: partID };
}

export function uploadPart(
  { name, mime, dataBase64 }: Contract.UploadedAttachmentFact,
): Extract<Legacy.PromptPart, { source: "upload" }> {
  return { kind: "file", source: "upload", name, mime, dataBase64 };
}

export function historyAttachment(
  { ref, attachment }: Contract.HistoryAttachmentFact,
): Legacy.HistoryAttachment {
  return {
    ref: { messageID: ref.message, partID: ref.part },
    part: uploadPart(attachment),
  };
}

function historyPart(part: Contract.PromptPartFact): Legacy.PromptPart {
  const {
    kind,
    source,
    name,
    mime,
    dataBase64,
    text,
    path,
    range,
    from,
    label,
    uri,
    server,
    size,
    messageID,
    partID,
    sidecarID,
    mention,
  } = part;
  if (kind === "text" && text !== undefined) {
    return omitUndefined({ kind: "text", text, mention });
  }
  if (kind === "agent" && name !== undefined) {
    return omitUndefined({ kind: "agent", name, mention });
  }
  if (kind === "file") {
    if (source === "path" && path !== undefined) {
      return omitUndefined({
        kind: "file",
        source: "path",
        path,
        range: range ?? (from === undefined ? undefined : { start: from }),
        label,
        mention,
      });
    }
    if (name !== undefined && mime !== undefined) {
      if (source === "upload" && dataBase64 !== undefined) {
        return omitUndefined({
          ...uploadPart({ name, mime, dataBase64 }),
          mention,
        });
      }
      if (
        source === "history" && size !== undefined && messageID !== undefined &&
        partID !== undefined
      ) {
        return omitUndefined({
          kind: "file",
          source: "history",
          name,
          mime,
          size,
          messageID,
          partID,
          sidecarID,
          mention,
        });
      }
      if (source === "resource" && uri !== undefined && server !== undefined) {
        return omitUndefined({
          kind: "file",
          source: "resource",
          name,
          mime,
          uri,
          server,
          label,
          mention,
        });
      }
    }
  }
  throw new HarnessError(
    "unsupported",
    "The original prompt contains an unsupported part",
  );
}

export function historyEntry(
  { input, mode, parts, time, messageID }: Contract.PromptHistoryFact,
): Legacy.HistoryEntry {
  if (mode !== "normal" && mode !== "shell") {
    throw new HarnessError(
      "unsupported",
      "The original prompt has an unsupported mode",
    );
  }
  return {
    input,
    time,
    ...(messageID === undefined ? {} : { messageID }),
    mode: mode as Legacy.HistoryEntry["mode"],
    parts: parts.map(historyPart),
  };
}

export function optionalHistoryEntry(
  fact: Contract.PromptHistoryFact,
): Legacy.HistoryEntry | undefined {
  try {
    return historyEntry(fact);
  } catch (error) {
    if (error instanceof HarnessError && error.code === "unsupported") {
      return undefined;
    }
    throw error;
  }
}

export function imageListInput(
  { id, before, source, filter, limit }: Legacy.TaskImagePageInput,
): Contract.ImagesListInput {
  return omitUndefined({
    id: id as Contract.SessionID,
    before: before &&
      { sequence: before[0], message: before[1], part: before[2] },
    source,
    filter,
    limit,
  });
}

export function imageListFact(
  { id: _id, next, items, ...page }: Legacy.TaskImagePage,
): Contract.ImagesListResult {
  return {
    ...page,
    items: items.map(function fact({ messageID, partID, ...item }) {
      return { ...item, message: messageID, part: partID };
    }),
    ...(next &&
      { cursor: { sequence: next[0], message: next[1], part: next[2] } }),
  };
}

function imageItem(value: Contract.ImageFact): Legacy.TaskImageItem[] {
  const {
    message,
    part,
    source,
    name,
    mime,
    size,
    path,
    tool,
    agent,
    text,
    created,
  } = value;
  if (source !== "attached" && source !== "tool") return [];
  return [omitUndefined({
    messageID: message,
    partID: part,
    source: source as Legacy.ImageSource,
    name,
    mime,
    size,
    path,
    tool,
    agent,
    text,
    created,
  })];
}

export function imagePage(
  id: string,
  result: Contract.ImagesListResult,
): Legacy.TaskImagePage {
  const { cursor, ...page } = result;
  return omitUndefined({
    ...page,
    id,
    items: page.items.flatMap(imageItem),
    next: cursor && [cursor.sequence, cursor.message, cursor.part],
  });
}

function knownProjectField(value: string): value is Legacy.ProjectEditField {
  return value === "name" || value === "color" || value === "icon" ||
    value === "startScript";
}

export function projectSettings(
  { project, workspace, iconSource, values, fields, colors, hints }:
    Contract.NativeProjectSettingsFact,
): Legacy.ProjectEditSnapshot {
  return omitUndefined({
    projectID: project.id,
    directory: workspace.kind === "directory" ? workspace.path ?? "" : "",
    iconSource,
    fields: fields.filter(knownProjectField),
    values: {
      name: values.name ?? "",
      icon: values.icon ?? "",
      color: values.color ?? "",
      startScript: values.startScript ?? "",
    },
    colors: [...colors ?? []],
    hints: [...hints ?? []],
  });
}
