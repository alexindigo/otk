// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import type { Harness } from "@otk/harness";
import {
  assertProjectEditBase,
  type ContentSession,
  type OperationContext,
  type QuestionRequest,
} from "@otk/protocol";
import { publicReadFailure } from "./read-failure.ts";
import {
  attachmentReference,
  commandInput,
  commandOption,
  directoryWorkspace,
  historyAttachment,
  historyEntry,
  imageListInput,
  imagePage,
  omitUndefined,
  projectSettings,
  shellInput,
  submissionResult,
  uploadPart,
} from "./capability-data.ts";

export type Declare = (member: string) => boolean;

interface CallServices {
  call(signal?: AbortSignal, operation?: OperationContext): Contract.Call;
  read<T>(
    member: string,
    input: unknown,
    context: Contract.Call,
    fallback: () => Promise<T>,
  ): Promise<T>;
  result<T>(result: Promise<T>): Promise<T>;
  session(fact: Contract.SessionFact): ContentSession;
  listQuestions(id: string, signal?: AbortSignal): Promise<QuestionRequest[]>;
  withRemovalIntent?(id: string, remove: () => Promise<void>): Promise<void>;
}

const capabilityMembers: {
  readonly [
    K in Exclude<keyof Contract.AdapterCapabilities, "prompt.delivery">
  ]: readonly (keyof NonNullable<Contract.AdapterCapabilities[K]> & string)[];
} = {
  "tools.host": ["attach"],
  "sessions.create": ["create", "idempotency", "find"],
  "sessions.live": ["retainedInventory", "hold", "release", "outcomes"],
  prompt: ["send", "abort", "findSubmission", "checkSubmission", "withdraw"],
  permissions: ["list", "current", "reply"],
  "catalogs.session": ["models", "agents", "resources"],
  "catalogs.directory": ["watch", "demand", "refresh"],
  commands: ["run", "list"],
  files: ["find"],
  history: ["entry", "list", "attachment", "attachments"],
  questions: ["list", "answer"],
  forms: ["list", "reply", "cancel"],
  "messages.snapshot": ["snapshot", "metadata"],
  "revert.commit": ["latest"],
  usage: ["get"],
  providers: [
    "list",
    "models",
    "start",
    "attempt",
    "complete",
    "cancel",
    "account",
    "refresh",
    "signIn",
  ],
  "sessions.actions": ["rename", "remove", "fork", "compact", "archive"],
  "sessions.queue": ["resume"],
  "sessions.transfer": [
    "listNativeSessions",
    "quiescence",
    "availableModels",
    "exportSession",
    "importSession",
    "exportCredentials",
    "importCredentials",
    "removeUnownedCopy",
  ],
  revert: ["revert"],
  "revert.code": ["revert"],
  restore: ["restore", "settle"],
  shell: ["run"],
  "shell.terminate": ["terminate"],
  images: ["list", "attachment"],
  source: ["read"],
  "projects.native": ["read", "edit", "list"],
  activity: ["activeSessions"],
  "models.warm": ["warm", "release"],
  "index.background": ["setup", "reads"],
};

function hasDeclaredMember(
  group: string,
  member: string,
  implementation: unknown,
): boolean {
  return typeof implementation === "function" ||
    (group === "sessions.create" && member === "idempotency" &&
      implementation === "witness");
}

export function declaredMembers(
  capabilities: Contract.AdapterCapabilities,
  status?: ReadonlySet<string>,
): string[] {
  const names = new Set<string>();
  if (
    capabilities["prompt.delivery"] !== undefined &&
    statusIncludes(status, "prompt.delivery")
  ) {
    names.add("prompt.delivery");
  }
  const groups = new Set<string>([
    ...Object.keys(capabilityMembers),
    ...Object.keys(capabilities),
  ]);
  for (const group of groups) {
    if (group === "prompt.delivery") continue;
    const value = Reflect.get(capabilities, group);
    if (value === undefined || value === null || typeof value !== "object") {
      continue;
    }
    const members = new Set<string>(
      Reflect.get(capabilityMembers, group) as readonly string[] ?? [],
    );
    for (const member in value) members.add(member);
    for (const member of members) {
      const implementation = Reflect.get(value, member);
      if (!hasDeclaredMember(group, member, implementation)) continue;
      const name = `${group}.${member}`;
      if (statusIncludes(status, name)) names.add(name);
    }
  }
  return [...names].sort();
}

function statusIncludes(
  status: ReadonlySet<string> | undefined,
  name: string,
): boolean {
  if (!status || status.has(name.toLowerCase())) return true;
  // The shipped declaration for the create action is its capability name.
  // It does not declare the separate witness read.
  return name === "sessions.create.create" && status.has("sessions.create");
}

function importOutcome(
  value: string,
):
  | "imported"
  | "conflict-existing"
  | "conflict-message"
  | "rejected"
  | "unknown" {
  switch (value) {
    case "imported":
    case "conflict-existing":
    case "conflict-message":
    case "rejected":
      return value;
    default:
      return "unknown";
  }
}

export function sessionQueueResumeOutcome(
  value: string,
): "resumed" | "already-running" | "empty" | "unknown" {
  switch (value) {
    case "resumed":
    case "already-running":
    case "empty":
      return value;
    default:
      return "unknown";
  }
}

export function additionalCapabilities(
  capabilities: Contract.AdapterCapabilities,
  declared: Declare,
  { call, read, result, session, listQuestions, withRemovalIntent }:
    CallServices,
): Harness["capabilities"] {
  const {
    commands,
    files,
    history,
    questions,
    "sessions.actions": actions,
    "sessions.queue": sessionQueue,
    "sessions.transfer": transfer,
    revert,
    "revert.code": code,
    restore,
    shell,
    "shell.terminate": terminate,
    images,
    source,
    "projects.native": projects,
  } = capabilities;
  return {
    ...(commands?.run && commands.list && declared("commands.run") &&
      declared("commands.list") && {
      commands: {
        async command(input, operation) {
          return submissionResult(
            await result(
              commands.run!(commandInput(input), call(undefined, operation)),
            ),
          );
        },
        async listCommands(id, signal) {
          const { items } = await result(
            commands.list!({ id: id as Contract.SessionID }, call(signal)),
          );
          return items.map(commandOption);
        },
      },
    }),
    ...(files?.find && declared("files.find") && {
      files: {
        async findFiles(id, query, signal) {
          const { items } = await result(
            files.find!({ id: id as Contract.SessionID, query }, call(signal)),
          );
          return items.map(function file({ path, directory }) {
            return { path, directory };
          });
        },
      },
    }),
    ...(history?.entry && history.list && history.attachment &&
      history.attachments &&
      declared("history.entry") && declared("history.list") &&
      declared("history.attachment") && declared("history.attachments") && {
      history: {
        async entry(id, message, signal) {
          const input = { id: id as Contract.SessionID, message };
          const context = call(signal);
          const { entry } = await result(
            read("history.entry", input, context, function mainRead() {
              return history.entry!(input, context);
            }),
          );
          return entry && historyEntry(entry);
        },
        async listHistory(signal, directory) {
          const input = directory === undefined
            ? {}
            : { workspace: directoryWorkspace(directory) };
          const context = call(signal);
          const { items } = await result(
            read("history.list", input, context, function mainRead() {
              return history.list!(input, context);
            }),
          );
          return items.map(historyEntry);
        },
        async attachment(ref, signal) {
          const input = { ref: attachmentReference(ref) };
          const context = call(signal);
          const { attachment } = await result(
            read("history.attachment", input, context, function mainRead() {
              return history.attachment!(input, context);
            }),
          );
          return uploadPart(attachment);
        },
        async attachments(refs, signal) {
          const input = { refs: refs.map(attachmentReference) };
          const context = call(signal);
          const { items } = await result(
            read("history.attachments", input, context, function mainRead() {
              return history.attachments!(input, context);
            }),
          );
          return items.map(historyAttachment);
        },
      },
    }),
    ...(questions?.list && questions.answer && declared("questions.list") &&
      declared("questions.answer") && {
      questions: {
        listQuestions,
        async answerQuestion(requestID, answers, operation) {
          await result(
            questions.answer!(
              omitUndefined({ requestID, answers }),
              call(undefined, operation),
            ),
          );
        },
      },
    }),
    ...(actions?.rename && actions.remove && actions.fork && actions.compact &&
      declared("sessions.actions.rename") &&
      declared("sessions.actions.remove") &&
      declared("sessions.actions.fork") &&
      declared("sessions.actions.compact") && {
      sessionActions: {
        async rename(id, title, operation) {
          const value = await result(
            actions.rename!(
              { id: id as Contract.SessionID, title },
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
        async remove(id, operation) {
          const context = call(undefined, operation);
          context.signal.throwIfAborted();
          const perform = actions.remove!.bind(actions);
          async function remove() {
            await result(
              perform(
                { id: id as Contract.SessionID },
                context,
              ),
            );
          }
          if (withRemovalIntent) await withRemovalIntent(id, remove);
          else await remove();
        },
        async fork(id, through, operation) {
          const value = await result(
            actions.fork!(
              omitUndefined({ id: id as Contract.SessionID, through }),
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
        async compact(id, model, operation) {
          await result(
            actions.compact!(
              { id: id as Contract.SessionID, model },
              call(undefined, operation),
            ),
          );
        },
      },
    }),
    ...(actions?.archive && declared("sessions.actions.archive") && {
      sessionArchive: {
        async archive(id, archived, operation) {
          const value = await result(
            actions.archive!(
              { id: id as Contract.SessionID, archived },
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
      },
    }),
    ...(sessionQueue?.resume && declared("sessions.queue.resume") && {
      sessionQueue: {
        async resumeQueue(id, operation) {
          const value = await result(
            sessionQueue.resume!(
              { id: id as Contract.SessionID },
              call(undefined, operation),
            ),
          );
          return { outcome: sessionQueueResumeOutcome(value.outcome) };
        },
      },
    }),
    ...(transfer?.listNativeSessions && transfer.quiescence &&
      transfer.availableModels && transfer.exportSession &&
      transfer.importSession && transfer.removeUnownedCopy &&
      declared("sessions.transfer.listNativeSessions") &&
      declared("sessions.transfer.quiescence") &&
      declared("sessions.transfer.availableModels") &&
      declared("sessions.transfer.exportSession") &&
      declared("sessions.transfer.importSession") &&
      declared("sessions.transfer.removeUnownedCopy") && {
      sessionTransfer: {
        listNativeSessions(input, signal) {
          return result(transfer.listNativeSessions!(input, call(signal)));
        },
        async quiescence(input, signal) {
          const value = await result(transfer.quiescence!(input, call(signal)));
          const { agent, model, variant } = value.effectiveSelection;
          return {
            ...value,
            effectiveSelection: omitUndefined({
              agent,
              model: model && {
                provider: model.provider ?? "",
                model: model.model,
              },
              variant,
            }),
          };
        },
        availableModels(input, signal) {
          return result(transfer.availableModels!(input, call(signal)));
        },
        exportSession(input, signal) {
          return result(transfer.exportSession!(input, call(signal)));
        },
        async importSession(input, signal) {
          const value = await result(
            transfer.importSession!(input, call(signal)),
          );
          return omitUndefined({
            outcome: importOutcome(value.outcome),
            reason: value.reason,
          });
        },
        ...(transfer.exportCredentials &&
          declared("sessions.transfer.exportCredentials") && {
          exportCredentials(input, signal) {
            return result(transfer.exportCredentials!(input, call(signal)));
          },
        }),
        ...(transfer.importCredentials &&
          declared("sessions.transfer.importCredentials") && {
          importCredentials(input, signal) {
            return result(transfer.importCredentials!(input, call(signal)));
          },
        }),
        removeUnownedCopy(input, signal) {
          return result(transfer.removeUnownedCopy!(input, call(signal)));
        },
      },
    }),
    ...(revert?.revert && declared("revert.revert") && {
      revert: {
        async revert(id, message, operation) {
          const value = await result(
            revert.revert!(
              { id: id as Contract.SessionID, message },
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
      },
    }),
    ...(code?.revert && declared("revert.code.revert") && {
      revertCode: {
        async revert(id, message, operation) {
          const value = await result(
            code.revert!(
              { id: id as Contract.SessionID, message },
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
      },
    }),
    ...(restore?.restore && declared("restore.restore") && {
      restore: {
        async restore(id, operation) {
          const value = await result(
            restore.restore!(
              { id: id as Contract.SessionID },
              call(undefined, operation),
            ),
          );
          return session(value.session);
        },
        ...(restore.settle && declared("restore.settle") && {
          async settle(
            id: string,
            after: number,
            operation?: OperationContext,
          ) {
            const value = await result(
              restore.settle!(
                { id: id as Contract.SessionID, after },
                call(undefined, operation),
              ),
            );
            return session(value.session);
          },
        }),
      },
    }),
    ...(shell?.run && declared("shell.run") && {
      shell: {
        async shell(input, operation) {
          return submissionResult(
            await result(
              shell.run!(shellInput(input), call(undefined, operation)),
            ),
          );
        },
      },
    }),
    ...(terminate?.terminate && declared("shell.terminate.terminate") && {
      "shell.terminate": {
        async terminate(id, shellID, operation) {
          await result(
            terminate.terminate!(
              { id: id as Contract.SessionID, shellID },
              call(undefined, operation),
            ),
          );
        },
      },
    }),
    ...(images?.list && images.attachment && declared("images.list") &&
      declared("images.attachment") && {
      images: {
        async list(page, signal) {
          const input = imageListInput(page);
          const context = call(signal);
          return imagePage(
            page.id,
            await result(
              read("images.list", input, context, function mainRead() {
                return images.list!(input, context);
              }),
            ),
          );
        },
        async attachment({ sessionID, maxBytes, ...ref }, signal) {
          const input = {
            id: sessionID as Contract.SessionID,
            maxBytes,
            ref: attachmentReference(ref),
          };
          const context = call(signal);
          const { attachment } = await result(
            read("images.attachment", input, context, function mainRead() {
              return images.attachment!(input, context);
            }),
          );
          return attachment ? uploadPart(attachment) : null;
        },
      },
    }),
    ...(source?.read && declared("source.read") && {
      source: {
        async getSource(id, ref, signal) {
          try {
            const { source: { kind, preview, bytes, truncated } } =
              await result(
                source.read!(
                  { id: id as Contract.SessionID, ref },
                  call(signal),
                ),
              );
            return { kind, preview, bytes, truncated };
          } catch (error) {
            throw publicReadFailure(error);
          }
        },
      },
    }),
    ...(projects?.read && projects.edit && declared("projects.native.read") &&
      declared("projects.native.edit") && {
      projectEdit: {
        async read(directory, signal) {
          const { settings } = await result(
            projects.read!(
              { workspace: directoryWorkspace(directory) },
              call(signal),
            ),
          );
          return projectSettings(settings);
        },
        async prepare(target, patch, signal, expected) {
          const workspace = directoryWorkspace(target.directory);
          // Only a compare-and-set needs a value snapshot here. The adapter
          // validates the target and writable fields before its effect fence.
          if (expected !== undefined) {
            const { settings } = await result(
              projects.read!({ workspace }, call(signal)),
            );
            assertProjectEditBase(
              target,
              projectSettings(settings),
              patch,
              expected,
            );
          }
          const input = omitUndefined({
            workspace,
            projectID: target.projectID,
            patch,
            expected,
          });
          return async function edit(operation?: OperationContext) {
            return projectSettings(
              (await result(projects.edit!(input, call(signal, operation))))
                .settings,
            );
          };
        },
      },
    }),
  };
}
