// SPDX-License-Identifier: LGPL-3.0-only
import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ApprovalOptionFact,
  Call,
  PermissionReplyInput,
  QuestionsAnswerInput,
  RequestFact,
  RequestsReport,
  SessionID,
} from "@otk/contract";
import { AdapterFailure, objects, type ObjectValue, text } from "./failure.ts";
import { questionChoices, toolFields } from "./tools.ts";

type AskOptions = Parameters<CanUseTool>[2];
interface Choice {
  option: ApprovalOptionFact;
  result(note?: string): PermissionResult;
}

const lasting = ["userSettings", "projectSettings", "localSettings"];
const scopes: Record<string, string> = {
  userSettings: "in all projects",
  projectSettings: "in this project, for everyone",
  localSettings: "in this project",
  session: "for this session",
};

/** Marks of an ask that only a person may answer. OTK's automatic approval
 * takes `allow_once`, so these get a kind of their own. */
export function needsPerson(options: AskOptions): boolean {
  const ask: AskOptions & { requiresUserInteraction?: unknown } = options;
  return ask.requiresUserInteraction === true || ask.defaultToNo === true ||
    ask.autoModeUnchecked === true || ask.matchedAskRule !== undefined;
}

/** What a suggestion would grant, and for how long. Undefined: it is no grant
 * this adapter can describe, so it is not offered. */
export function suggestionLabel(update: PermissionUpdate): string | undefined {
  const scope = scopes[update.destination];
  if (!scope) return;
  if (update.type === "addRules" && update.behavior === "allow") {
    const rules = update.rules.map(({ toolName, ruleContent }) =>
      ruleContent ? `${toolName}(${ruleContent})` : toolName
    );
    return `Allow ${rules.join(", ")} ${scope}`;
  }
  if (update.type === "addDirectories") {
    return `Allow work in ${update.directories.join(", ")} ${scope}`;
  }
  if (update.type === "setMode") {
    return `Allow and switch to ${update.mode} mode ${scope}`;
  }
}

function suggestions(options: AskOptions): Choice[] {
  if (options.suppressAlwaysAllowRule) return [];
  return (options.suggestions ?? []).flatMap((update, index): Choice[] => {
    const label = suggestionLabel(update);
    if (!label) return [];
    return [{
      option: {
        id: `suggestion:${index}`,
        label,
        kind: lasting.includes(update.destination)
          ? "allow_always"
          : "claude:allow_session",
      },
      result: () => ({ behavior: "allow", updatedPermissions: [update] }),
    }];
  });
}

const allow = (): PermissionResult => ({ behavior: "allow" });
const deny = (fallback: string) => (note?: string): PermissionResult => ({
  behavior: "deny",
  message: note?.trim() || fallback,
});

function approvalChoices(options: AskOptions): Choice[] {
  return [
    {
      option: {
        id: "allow",
        label: "Allow once",
        kind: needsPerson(options) ? "claude:allow_once" : "allow_once",
      },
      result: allow,
    },
    ...suggestions(options),
    {
      option: { id: "deny", label: "Deny", kind: "reject_once" },
      result: deny("The user denied this."),
    },
  ];
}

/** Accepting a plan is a decision about the work, never an automatic one. */
function planChoices(options: AskOptions): Choice[] {
  return [
    {
      option: {
        id: "accept",
        label: "Accept plan",
        kind: "claude:accept_plan",
      },
      result: allow,
    },
    ...suggestions(options).map((choice) => ({
      ...choice,
      option: { ...choice.option, kind: "claude:accept_plan" },
    })),
    {
      option: { id: "deny", label: "Keep planning", kind: "reject_once" },
      result: deny("The user wants to keep planning."),
    },
  ];
}

function approvalDetail(
  name: string,
  input: ObjectValue,
  options: AskOptions,
): NonNullable<RequestFact["detail"]> {
  if (name === "ExitPlanMode") {
    return { kind: "generic", summary: text(input.plan) || "No plan text." };
  }
  const fields = toolFields(name, input);
  if (fields.kind === "bash") {
    return { kind: "bash", command: fields.command ?? "" };
  }
  if (fields.kind === "edit") {
    return { kind: "edit", files: fields.files ?? [] };
  }
  const reasons = [
    options.description,
    options.decisionReason,
    fields.path || fields.url || fields.query || fields.pattern ||
    fields.input,
  ].filter((reason) => reason);
  return { kind: "generic", summary: reasons.join("\n") || name };
}

export function approvalRequest(
  id: string,
  name: string,
  input: ObjectValue,
  options: AskOptions,
  time: number,
): { request: RequestFact; choices: Choice[] } {
  const plan = name === "ExitPlanMode";
  const choices = plan ? planChoices(options) : approvalChoices(options);
  const title = options.title ??
    (plan ? "Plan ready" : `Use ${options.displayName ?? name}`);
  return {
    choices,
    request: {
      kind: "permission",
      id,
      permissionKind: name,
      title: options.agentID ? `Subagent: ${title}` : title,
      patterns: options.blockedPath ? [options.blockedPath] : [],
      alwaysPatterns: [],
      detail: approvalDetail(name, input, options),
      toolCall: options.toolUseID,
      time,
      options: choices.map(({ option }) => option),
    },
  };
}

export function questionRequest(
  id: string,
  input: ObjectValue,
  options: Pick<AskOptions, "toolUseID">,
  time: number,
): RequestFact {
  const native = objects(input.questions);
  return {
    kind: "question",
    id,
    toolCall: options.toolUseID,
    time,
    questions: questionChoices(input).map((question, index) => ({
      ...question,
      header: text(native[index].header),
      multiple: native[index].multiSelect === true,
      custom: true,
    })),
  };
}

/** The answer in the form of the question as Claude Code asked it. */
export function questionResult(
  input: ObjectValue,
  answers: QuestionsAnswerInput["answers"],
): PermissionResult {
  if (!answers) {
    return { behavior: "deny", message: "The user dismissed the question." };
  }
  const given = objects(input.questions).flatMap((question, index) => {
    const answer = answers[index]?.filter((value) => value) ?? [];
    return answer.length
      ? [[text(question.question) ?? "", answer.join(", ")]]
      : [];
  });
  return {
    behavior: "allow",
    updatedInput: { ...input, answers: Object.fromEntries(given) },
  };
}

interface Pending {
  session: SessionID;
  request: RequestFact;
  choices: readonly Choice[];
  input: ObjectValue;
  answered: PromiseWithResolvers<PermissionResult>;
}

/** What the running processes wait for. A pending ask lives only as long as
 * the process that asked. */
export class RequestQueue {
  readonly #pending = new Map<string, Pending>();

  constructor(
    private readonly report: (input: Omit<RequestsReport, "stream">) => void,
    private readonly now: () => number,
  ) {}

  list(session: SessionID, kind: "permission" | "question"): RequestFact[] {
    return [...this.#pending.values()].filter((pending) =>
      pending.session === session && pending.request.kind === kind
    ).map(({ request }) => request);
  }

  has(session: SessionID): boolean {
    return [...this.#pending.values()].some((pending) =>
      pending.session === session
    );
  }

  /** The SDK's callback for one session. */
  asks(session: SessionID): CanUseTool {
    return (name, input, options) => {
      const id = `${options.requestId ?? crypto.randomUUID()}`;
      const { request, choices } = name === "AskUserQuestion"
        ? {
          request: questionRequest(id, input, options, this.now()),
          choices: [],
        }
        : approvalRequest(id, name, input, options, this.now());
      const answered = Promise.withResolvers<PermissionResult>();
      const pending: Pending = { session, request, choices, input, answered };
      this.#pending.set(id, pending);
      const withdraw = () => this.#settle(pending, cancelled);
      if (options.signal.aborted) withdraw();
      else {
        options.signal.addEventListener("abort", withdraw, { once: true });
        this.report({ session, upsert: [request] });
      }
      return answered.promise.finally(() =>
        options.signal.removeEventListener("abort", withdraw)
      );
    };
  }

  #current(id: string, kind: string): Pending {
    const pending = this.#pending.get(id);
    if (pending?.request.kind === kind) return pending;
    throw new AdapterFailure(kind, `This ${kind} is no longer pending.`);
  }

  async reply(
    { requestID, optionId, note }: PermissionReplyInput,
    { operation }: Pick<Call, "operation">,
  ) {
    const pending = this.#current(requestID, "permission");
    const choice = pending.choices.find(({ option }) => option.id === optionId);
    if (!choice) {
      throw new AdapterFailure("permission", "This choice was not offered.");
    }
    await operation?.beforeEffect();
    this.#current(requestID, "permission");
    this.#settle(pending, choice.result(note));
    return {};
  }

  async answer(
    { requestID, answers }: QuestionsAnswerInput,
    { operation }: Pick<Call, "operation">,
  ) {
    const pending = this.#current(requestID, "question");
    await operation?.beforeEffect();
    this.#current(requestID, "question");
    this.#settle(pending, questionResult(pending.input, answers));
    return {};
  }

  #settle(pending: Pending, result: PermissionResult) {
    const { session, request, answered } = pending;
    if (!this.#pending.delete(request.id)) return;
    answered.resolve(result);
    this.report({ session, remove: [request.id] });
  }

  /** The process that asked is gone. */
  retire(session: SessionID) {
    for (const pending of [...this.#pending.values()]) {
      if (pending.session === session) this.#settle(pending, cancelled);
    }
  }
}

const cancelled: PermissionResult = {
  behavior: "deny",
  message: "The request was withdrawn.",
};
