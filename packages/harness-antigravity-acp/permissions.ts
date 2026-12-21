// SPDX-License-Identifier: LGPL-3.0-only
import type {
  ApprovalOptionFact,
  Call,
  Context,
  PermissionReplyInput,
  RequestFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import { AdapterFailure, expectObject, expectText, text } from "./acp.ts";
import { antigravitySessionID as ids } from "./ids.ts";
import { AcpError } from "./rpc.ts";

export function offeredOptions(raw: unknown): ApprovalOptionFact[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new AcpError(-32602);
  const seen = new Set<string>();
  return raw.map(function option(value) {
    const { optionId, name, kind } = expectObject(value);
    const id = expectText(optionId), label = expectText(name);
    if (
      !id || !label || seen.has(id) || typeof kind !== "string" || !kind
    ) {
      throw new AcpError(-32602);
    }
    seen.add(id);
    return { id, label, kind };
  });
}

export function permissionRequest(
  id: string,
  raw: unknown,
  now: number,
): RequestFact {
  const { toolCall, options } = expectObject(raw);
  const tool = expectObject(toolCall);
  const title = text(tool.title) ?? "Tool permission";
  return {
    id,
    title,
    kind: "permission",
    permissionKind: text(tool.kind) ?? "tool",
    patterns: [],
    alwaysPatterns: [],
    options: offeredOptions(options),
    detail: { kind: "generic", summary: title },
    toolCall: expectText(tool.toolCallId),
    time: now,
  };
}

export function permissionResponse(optionId?: string) {
  return optionId === undefined
    ? { outcome: { outcome: "cancelled" as const } }
    : { outcome: { outcome: "selected" as const, optionId } };
}

type Pending = {
  session: SessionID;
  request: RequestFact;
  response: PromiseWithResolvers<ReturnType<typeof permissionResponse>>;
};

export class PermissionQueue {
  readonly #permissions = new Map<string, Pending>();

  constructor(
    readonly context: Context,
    readonly stream: () => StreamID | undefined,
  ) {}

  list(id: SessionID, { signal }: Call) {
    ids.decode(id);
    signal.throwIfAborted();
    return Promise.resolve({
      items: [...this.#permissions.values()].filter(
        function scoped(pending) {
          return pending.session === id;
        },
      ).map(function request(pending) {
        return pending.request;
      }),
    });
  }

  ask(stream: StreamID, session: SessionID, request: RequestFact) {
    const response = Promise.withResolvers<
      ReturnType<typeof permissionResponse>
    >();
    this.#permissions.set(request.id, { request, response, session });
    this.context.report.requests({ stream, session, upsert: [request] });
    return response.promise;
  }

  async reply(input: PermissionReplyInput, { operation }: Call) {
    const pending = this.#permissions.get(input.requestID);
    if (
      !pending?.request.options?.some((option) => option.id === input.optionId)
    ) {
      throw new AdapterFailure(
        "permission",
        "Permission option is no longer offered",
      );
    }
    await operation?.beforeEffect();
    if (this.#permissions.get(input.requestID) !== pending) {
      throw new AdapterFailure("permission", "Permission is no longer pending");
    }
    this.#finish(pending, input.optionId);
    return {};
  }

  #finish(pending: Pending, optionId?: string) {
    const { id } = pending.request;
    this.#permissions.delete(id);
    pending.response.resolve(permissionResponse(optionId));
    const stream = this.stream();
    if (stream) {
      this.context.report.requests({
        stream,
        session: pending.session,
        remove: [id],
      });
    }
  }

  retire(session?: SessionID) {
    for (const pending of this.#permissions.values()) {
      if (!session || pending.session === session) {
        this.#finish(pending);
      }
    }
  }
}
