// SPDX-License-Identifier: LGPL-3.0-only
import type * as Contract from "@otk/contract";
import type { Harness } from "@otk/harness";
import {
  assertProjectEditBase,
  type ContentSession,
  type OperationContext,
} from "@otk/protocol";
import { requestFactToOp } from "./bridge.ts";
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
  result<T>(result: Promise<T>): Promise<T>;
  session(fact: Contract.SessionFact): ContentSession;
  now(): number;
}

const capabilityMembers: {
  readonly [
    K in Exclude<keyof Contract.AdapterCapabilities, "prompt.delivery">
  ]: readonly (keyof NonNullable<Contract.AdapterCapabilities[K]> & string)[];
} = {
  "sessions.create": ["create", "idempotency", "find"],
  "sessions.live": ["hold", "release"],
  prompt: ["send", "abort", "findSubmission", "checkSubmission", "withdraw"],
  permissions: ["list", "reply"],
  "catalogs.session": ["models", "agents"],
  commands: ["run", "list"],
  files: ["find"],
  history: ["entry", "list", "attachment", "attachments"],
  questions: ["list", "answer"],
  "sessions.actions": ["rename", "remove", "fork", "compact", "archive"],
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

export function additionalCapabilities(
  capabilities: Contract.AdapterCapabilities,
  declared: Declare,
  { call, result, session, now }: CallServices,
): Harness["capabilities"] {
  const {
    commands,
    files,
    history,
    questions,
    "sessions.actions": actions,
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
          const { entry } = await result(
            history.entry!(
              { id: id as Contract.SessionID, message },
              call(signal),
            ),
          );
          return entry && historyEntry(entry);
        },
        async listHistory(signal, directory) {
          const { items } = await result(
            history.list!(
              directory === undefined
                ? {}
                : { workspace: directoryWorkspace(directory) },
              call(signal),
            ),
          );
          return items.map(historyEntry);
        },
        async attachment(ref, signal) {
          const { attachment } = await result(
            history.attachment!(
              { ref: attachmentReference(ref) },
              call(signal),
            ),
          );
          return uploadPart(attachment);
        },
        async attachments(refs, signal) {
          const { items } = await result(
            history.attachments!(
              { refs: refs.map(attachmentReference) },
              call(signal),
            ),
          );
          return items.map(historyAttachment);
        },
      },
    }),
    ...(questions?.list && questions.answer && declared("questions.list") &&
      declared("questions.answer") && {
      questions: {
        async listQuestions(id, signal) {
          const sid = id as Contract.SessionID;
          const { items } = await result(
            questions.list!({ id: sid }, call(signal)),
          );
          return items.flatMap(function question(item) {
            const op = requestFactToOp(sid, item, now());
            return op?.op === "question.upsert"
              ? [omitUndefined(op.request)]
              : [];
          });
        },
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
          await result(
            actions.remove!(
              { id: id as Contract.SessionID },
              call(undefined, operation),
            ),
          );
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
        async list(input, signal) {
          return imagePage(
            input.id,
            await result(images.list!(imageListInput(input), call(signal))),
          );
        },
        async attachment({ sessionID, maxBytes, ...ref }, signal) {
          const { attachment } = await result(
            images.attachment!({
              id: sessionID as Contract.SessionID,
              maxBytes,
              ref: attachmentReference(ref),
            }, call(signal)),
          );
          return attachment ? uploadPart(attachment) : null;
        },
      },
    }),
    ...(source?.read && declared("source.read") && {
      source: {
        async getSource(id, ref, signal) {
          const { source: { kind, preview, bytes, truncated } } = await result(
            source.read!({ id: id as Contract.SessionID, ref }, call(signal)),
          );
          return { kind, preview, bytes, truncated };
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
          const { settings } = await result(
            projects.read!({ workspace }, call(signal)),
          );
          assertProjectEditBase(
            target,
            projectSettings(settings),
            patch,
            expected,
          );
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
