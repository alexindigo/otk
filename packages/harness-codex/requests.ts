// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Call,
  PermissionReplyInput,
  QuestionsAnswerInput,
  ReportPort,
  RequestFact,
  SessionID,
  StreamID,
  ToolCallFact,
} from "@otk/contract";
import {
  answerable,
  type Approval,
  type Choice,
  commandApproval,
  elicitationApproval,
  fileApproval,
  permissionsApproval,
} from "./approvals.ts";
import { AdapterFailure } from "./failure.ts";
import { codexSessionID as ids } from "./ids.ts";
import { questionAnswers, userQuestions } from "./questions.ts";
import { CodexError, type RequestID } from "./rpc.ts";
import { expectObject, expectText, object, text } from "./values.ts";

type RequestPorts = {
  report: ReportPort;
  stream(): StreamID | undefined;
  now(): number;
  /** The tool call a request is about, if its item was seen. */
  tool(thread: string, turn: string, item: string): ToolCallFact | undefined;
};

type Pending = {
  native: RequestID;
  thread: string;
  turn?: string;
  session: SessionID;
  request: RequestFact;
  choices?: readonly Choice[];
  /** Native IDs of the questions, for a question request. */
  keys?: readonly string[];
  response: PromiseWithResolvers<unknown>;
};

type Origin = Pick<Pending, "native" | "thread" | "turn" | "session">;

/** What Codex waits for a person to decide. Nothing here decides by itself. */
export class Requests {
  readonly #pending = new Map<string, Pending>();
  // Codex counts its requests from zero again in every child.
  readonly #scope = crypto.randomUUID();
  #count = 0;

  constructor(private readonly ports: RequestPorts) {}

  /** Settles with the native answer; anything unknown is refused. */
  async receive(
    native: RequestID,
    method: string,
    value: unknown,
  ): Promise<unknown> {
    const params = expectObject(value);
    const thread = expectText(params.threadId), turn = text(params.turnId);
    const from: Origin = { native, thread, turn, session: ids.encode(thread) };
    const tracked = () =>
      this.ports.tool(thread, turn ?? "", text(params.itemId) ?? "");
    switch (method) {
      case "item/commandExecution/requestApproval":
        return await this.#approve(
          from,
          commandApproval(params, tracked()),
        );
      case "item/fileChange/requestApproval":
        return await this.#approve(
          from,
          fileApproval(params, tracked()),
        );
      case "item/permissions/requestApproval":
        return await this.#approve(from, permissionsApproval(params));
      case "mcpServer/elicitation/request":
        return await this.#approve(from, elicitationApproval(params));
      case "item/tool/requestUserInput": {
        const { request, keys } = userQuestions(params);
        return await this.#ask(from, {
          ...request,
          kind: "question",
        }, { keys });
      }
      default:
        throw new CodexError(-32601);
    }
  }

  list(kind: "permission" | "question", id: SessionID, { signal }: Call) {
    signal.throwIfAborted();
    return Promise.resolve({
      items: [...this.#pending.values()].filter(({ session, request }) =>
        session === id && request.kind === kind
      ).map(({ request }) => request),
    });
  }

  async reply({ requestID, optionId }: PermissionReplyInput, call: Call) {
    const pending = this.#open(requestID);
    const choice = pending.choices?.find(({ id }) => id === optionId);
    if (!choice) {
      throw new AdapterFailure("permission", "That choice is not offered.");
    }
    await this.#answer(pending, choice.result, call);
    return {};
  }

  async answer({ requestID, answers }: QuestionsAnswerInput, call: Call) {
    const pending = this.#open(requestID);
    if (!pending.keys) {
      throw new AdapterFailure("question", "That is not a question.");
    }
    await this.#answer(pending, questionAnswers(pending.keys, answers), call);
    return {};
  }

  /** Withdraw what native events settled, whoever answered it. */
  notification(method: string, value: unknown) {
    const params = object(value);
    const settled = (pending: Pending): boolean => {
      switch (method) {
        case "serverRequest/resolved":
          return pending.native === params?.requestId;
        // Codex can report the end of a stopped turn before it withdraws the
        // requests of that turn, and nothing can answer them any more.
        case "turn/completed":
          return pending.turn === object(params?.turn)?.id;
        case "thread/closed":
        case "thread/deleted":
          return true;
        default:
          return false;
      }
    };
    for (const pending of [...this.#pending.values()]) {
      if (pending.thread === params?.threadId && settled(pending)) {
        this.#withdraw(pending);
      }
    }
  }

  /** The child that asked is gone, so no answer can reach it. */
  clear() {
    for (const pending of [...this.#pending.values()]) this.#withdraw(pending);
  }

  #approve(from: Origin, approval: Approval) {
    const { request, choices } = answerable(approval);
    return this.#ask(from, {
      ...request,
      kind: "permission",
      options: choices.map(({ id, label, kind }) => ({ id, label, kind })),
    }, { choices });
  }

  #ask(
    from: Origin,
    request: Omit<RequestFact, "id">,
    answers: Pick<Pending, "choices" | "keys">,
  ): Promise<unknown> {
    const stream = this.ports.stream();
    if (!stream) throw new CodexError(-32603);
    const pending: Pending = {
      ...from,
      ...answers,
      request: {
        ...request,
        id: `codex:${this.#scope}:${++this.#count}`,
        time: request.time ?? this.ports.now(),
      },
      response: Promise.withResolvers<unknown>(),
    };
    this.#pending.set(pending.request.id, pending);
    this.ports.report.requests({
      stream,
      session: pending.session,
      upsert: [structuredClone(pending.request)],
    });
    return pending.response.promise;
  }

  #open(id: string): Pending {
    const pending = this.#pending.get(id);
    if (!pending) {
      throw new AdapterFailure("request", "This is no longer pending.");
    }
    return pending;
  }

  async #answer(pending: Pending, result: unknown, call: Call) {
    await call.operation?.beforeEffect();
    call.signal.throwIfAborted();
    if (this.#open(pending.request.id) !== pending) return;
    this.#remove(pending);
    pending.response.resolve(result);
  }

  #withdraw(pending: Pending) {
    this.#remove(pending);
    pending.response.reject(new CodexError(-32600));
  }

  #remove({ request: { id }, session }: Pending) {
    this.#pending.delete(id);
    const stream = this.ports.stream();
    if (stream) this.ports.report.requests({ stream, session, remove: [id] });
  }
}
