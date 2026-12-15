// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterCapabilities,
  LocationRequestsReport,
  RequestFact,
  RequestsReport,
  SessionID,
  StreamID,
} from "@otk/contract";
import { directoryPath } from "./contract-workspace.ts";
import {
  belongsToSession,
  type FormAnswer,
  type FormRequest,
  type FormsCapability,
  OperationFailure,
  type PermissionReply,
  type PermissionRequest,
  type PermissionsCapability,
  type QuestionRequest,
  type SessionLookup,
} from "@otk/protocol";
import {
  type ActionOperation,
  callAction,
  callRead,
  errorTag,
  type NativeActions,
  type OpenCodeClient,
  permissionDecision,
  permissionOptions,
  type V2Client,
} from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { mapFileDiffs, record } from "./map.ts";
import { resolve } from "@std/path";

export { permissionDecision, permissionOptions } from "./client.ts";

type PendingPorts = {
  permissions: Required<NonNullable<AdapterCapabilities["permissions"]>>;
  questions: Required<NonNullable<AdapterCapabilities["questions"]>>;
  forms: Required<NonNullable<AdapterCapabilities["forms"]>>;
};

type NativePermission = Awaited<
  ReturnType<OpenCodeClient["permission"]["request"]["list"]>
>["data"][number];
type NativeForm = Awaited<
  ReturnType<OpenCodeClient["form"]["list"]>
>["data"][number];
type Location = { directory: string; workspaceID?: string };
type Unlocated = { kind: "permission"; raw: NativePermission } | {
  kind: "form";
  raw: NativeForm;
};
export type PendingRoute = {
  id: string;
  kind: Unlocated["kind"];
  sessionID: string;
  directory: string;
};

function permissionFact(
  { sessionID, kind, options, ...request }: PermissionRequest,
): RequestFact {
  return {
    ...request,
    kind: "permission",
    permissionKind: kind,
    options: [...options],
    ownerSessionID: sessionID as SessionID,
  };
}

export function questionFact(
  { sessionID, ...request }: QuestionRequest,
): RequestFact {
  return {
    ...request,
    kind: "question",
    ownerSessionID: sessionID as SessionID,
  };
}

function formFact(
  { owner, instance: _, ...request }: FormRequest,
): RequestFact {
  return {
    ...request,
    kind: "form",
    owner: owner.kind === "session" ? { kind: "session" } : owner,
    ...(owner.kind === "session"
      ? { ownerSessionID: owner.sessionID as SessionID }
      : {}),
  };
}
/** Convert direct request observations without carrying an OTK recipient route. */
export function pendingReport(
  stream: StreamID,
  id: string,
  operation: Parameters<V2Pending["changed"]>[1],
): RequestsReport | undefined {
  const session = id as SessionID;
  switch (operation.op) {
    case "permission.upsert": {
      return {
        stream,
        session,
        upsert: [
          withoutOwnerSession({
            ...permissionFact(operation.request),
            fresh: true,
          }),
        ],
      };
    }
    case "question.upsert": {
      return {
        stream,
        session,
        upsert: [withoutOwnerSession(questionFact(operation.request))],
      };
    }
    case "form.upsert": {
      if (operation.request.owner.kind !== "session") return;
      return {
        stream,
        session,
        upsert: [withoutOwnerSession(formFact(operation.request))],
      };
    }
    case "permission.remove":
      return { stream, session, remove: [operation.requestID] };
    case "form.remove":
      return { stream, session, remove: [operation.requestID], view: "form" };
    case "question.remove":
      return {
        stream,
        session,
        remove: [operation.requestID],
        view: "question",
      };
  }
}

function withoutOwnerSession(
  { ownerSessionID: _, ...fact }: RequestFact,
): RequestFact {
  return fact;
}

/** One canonical pending-request owner; routing location stays private to this adapter.
 * Every request it admits, from a live event or an inventory, is reported. */
export class V2Pending {
  #settled = new Set<string>();
  #unlocated = new Map<string, Unlocated>();
  #permissions = new Map<
    string,
    {
      request: PermissionRequest;
      location: Location;
      source?: NativePermission["source"];
      details?: Promise<void>;
    }
  >();
  #forms = new Map<
    string,
    {
      request: FormRequest;
      native: string;
      location: Location;
      question?: import("@otk/protocol").QuestionRequest;
    }
  >();
  #listeners = new Set<() => void>();
  readonly permissions: Omit<PermissionsCapability, "replyPermission"> & {
    replyPermission(
      input: Omit<PermissionReply, "sessionID"> & { sessionID?: string },
      operation?: ActionOperation,
    ): Promise<void>;
  };
  readonly forms: NativeActions<FormsCapability>;
  readonly questions: NativeActions<
    import("@otk/protocol").QuestionsCapability
  >;
  readonly contract: PendingPorts = {
    permissions: {
      list: ({ id }, call) =>
        callRead(call, async (signal) => ({
          items: (await this.permissions.listPermissions(id, signal)).map(
            permissionFact,
          ),
        })),
      reply: ({ requestID, optionId, note }, call) =>
        callAction(call, async (operation) => {
          await this.permissions.replyPermission({
            requestID,
            optionId,
            message: note,
          }, operation);
          return {};
        }),
    },
    questions: {
      list: ({ id }, call) =>
        callRead(call, async (signal) => ({
          items: (await this.questions.listQuestions(id, signal)).map(
            questionFact,
          ),
        })),
      answer: ({ requestID, answers }, call) =>
        callAction(call, async (operation) => {
          await this.questions.answerQuestion(
            requestID,
            answers?.map((row) => [...row]),
            operation,
          );
          return {};
        }),
    },
    forms: {
      list: ({ id, workspace }, call) =>
        callRead(call, async (signal) => ({
          items: (await this.forms.list({
            sessionID: id,
            directory: directoryPath(workspace),
          }, signal)).map(function listForm(request) {
            return formFact(
              request.presentation === "question"
                ? { ...request, questionID: request.id }
                : request,
            );
          }),
        })),
      reply: ({ requestID, answer }, call) =>
        callAction(call, async (operation) => {
          await this.forms.reply(requestID, answer, operation);
          return {};
        }),
      cancel: ({ requestID, message }, call) =>
        callAction(call, async (operation) => {
          await this.forms.cancel(requestID, message, operation);
          return {};
        }),
    },
  };
  constructor(
    readonly client: () => V2Client,
    readonly entry: SessionLookup,
    readonly changed: (
      sessionID: string,
      op: import("@otk/protocol").ContentOp,
    ) => void,
    readonly observed: (
      sessionID: string,
      requestID: string,
      request: Record<string, unknown>,
    ) => void = () => {},
    readonly routed: (route: PendingRoute, removed?: true) => void = () => {},
    readonly needsLocation: (
      sessionID: string,
      op: Parameters<V2Pending["changed"]>[1],
    ) => void = function ignoreMissingLocation() {},
    readonly readClient: () => V2Client = client,
    readonly changedLocation: (
      value: Omit<LocationRequestsReport, "stream">,
    ) => void = () => {},
  ) {
    this.permissions = {
      listPermissions: async (id, signal) => {
        ids.decode(id);
        signal?.throwIfAborted();
        for (const pending of this.#permissions.values()) {
          if (!belongsToSession(pending.request.sessionID, id, entry)) continue;
          await this.enrichPermission(pending.request.id, signal);
        }
        signal?.throwIfAborted();
        return [...this.#permissions.values()].map((x) =>
          structuredClone(x.request)
        )
          .filter((x) => belongsToSession(x.sessionID, id, entry));
      },
      replyPermission: async (input, operation) => {
        const pending = this.#permissions.get(input.requestID);
        if (!pending) {
          return this.#requireSettlement("permission", input.requestID);
        }
        // The caller may display a root, but the request's asking identity is authoritative.
        const asking = pending.request.sessionID;
        const decision = permissionDecision(input.optionId);
        // In native V2, feedback converts a decline into a model correction.
        const message = input.message?.trim();
        try {
          await client().effect(
            (api) =>
              api.permission.reply({
                sessionID: ids.decode(asking),
                requestID: input.requestID,
                decision,
                ...(message ? { message } : {}),
              }),
            operation,
            [
              "PermissionNotFoundError",
              "PermissionAlreadySettledError",
              "AlreadySettledError",
            ],
          );
        } catch (error) {
          if (
            !(error instanceof OperationFailure &&
              error.outcome === "rejected" && error.facts?.status === 404)
          ) throw error;
          // A native permission 404 proves this identity is no longer answerable,
          // even if the response did not carry the SDK's tagged error envelope.
        }
        this.settle("permission", input.requestID, ids.decode(asking));
      },
    };
    this.forms = {
      list: (input = {}, signal) => {
        signal?.throwIfAborted();
        if (input.sessionID) ids.decode(input.sessionID);
        return Promise.resolve(
          [...this.#forms.values()].map((x) => structuredClone(x.request))
            .filter((x) =>
              (!input.directory || x.directory === input.directory) &&
              (!input.sessionID ||
                x.owner.kind === "session" &&
                  belongsToSession(x.owner.sessionID, input.sessionID, entry))
            ),
        );
      },
      reply: (id, answer, operation) =>
        this.#answer(id, answer, undefined, operation),
      cancel: (id, message, operation) =>
        this.#answer(id, undefined, message, operation),
      watch: (listener) => {
        this.#listeners.add(listener);
        return () => {
          this.#listeners.delete(listener);
        };
      },
    };
    this.questions = {
      listQuestions: (id, signal) => {
        ids.decode(id);
        signal?.throwIfAborted();
        return Promise.resolve(
          [...this.#forms.values()].flatMap((f) =>
            f.question && belongsToSession(f.question.sessionID, id, entry)
              ? [structuredClone(f.question)]
              : []
          ),
        );
      },
      answerQuestion: async (id, answers, operation) => {
        const pending = this.#forms.get(id);
        if (!pending?.question) return this.#requireSettlement("form", id);
        if (answers === undefined) {
          return await this.forms.cancel(id, undefined, operation);
        }
        const answer: FormAnswer = {};
        pending.request.fields.forEach((field, i) => {
          const values = answers[i]?.map((label) =>
            field.type === "string" || field.type === "multiselect"
              ? field.options?.find((option) =>
                option.label === label
              )?.value ?? label
              : label
          ) ?? [];
          if (field.type === "multiselect") {
            answer[field.key] = values;
          } else if (field.type === "string" && values.length) {
            answer[field.key] = values[0];
          }
        });
        await this.forms.reply(id, answer, operation);
      },
    };
  }

  enrichPermission(
    id: string,
    signal?: AbortSignal,
  ): Promise<void> | undefined {
    const pending = this.#permissions.get(id);
    if (
      !pending?.source || pending.request.kind !== "bash" ||
      pending.request.detail.kind !== "generic"
    ) return;
    return pending.details ??= this.#shellDetail(pending, signal).catch(
      function retryEnrichment(error) {
        pending.details = undefined;
        throw error;
      },
    );
  }
  /** Publish from retained authority when a session's recipient route changes. */
  publishOwners(
    owners: ReadonlySet<string>,
    locate: (id: string) => Location | undefined,
  ): void {
    for (const { request } of this.#permissions.values()) {
      if (owners.has(request.sessionID)) {
        this.changed(request.sessionID, { op: "permission.upsert", request });
      }
    }
    for (const { request, question } of this.#forms.values()) {
      if (
        request.owner.kind === "session" &&
        owners.has(request.owner.sessionID)
      ) {
        const sessionID = request.owner.sessionID;
        this.changed(sessionID, { op: "form.upsert", request });
        if (question) {
          this.changed(sessionID, { op: "question.upsert", request: question });
        }
      }
    }
    for (const input of this.#unlocated.values()) {
      const owner = ids.encode(input.raw.sessionID);
      const location = owners.has(owner) ? locate(owner) : undefined;
      if (location) this.#acceptLive(location, input);
    }
  }
  *unlocatedOwners(): IterableIterator<string> {
    for (const { raw } of this.#unlocated.values()) yield raw.sessionID;
  }
  locateOwner(id: string, location: Location): void {
    const native = ids.decode(id);
    for (const input of this.#unlocated.values()) {
      if (input.raw.sessionID === native) this.#acceptLive(location, input);
    }
  }
  viewIDs(id: string): Record<"permission" | "question" | "form", string[]> {
    const views = {
      permission: [] as string[],
      question: [] as string[],
      form: [] as string[],
    };
    for (const { request } of this.#permissions.values()) {
      if (request.sessionID === id) views.permission.push(request.id);
    }
    for (const { request, question } of this.#forms.values()) {
      if (request.owner.kind === "session" && request.owner.sessionID === id) {
        views.form.push(request.id);
      }
      if (question?.sessionID === id) views.question.push(question.id);
    }
    return views;
  }
  *routes(): IterableIterator<PendingRoute> {
    for (const [id, { request, location }] of this.#permissions) {
      yield {
        kind: "permission",
        id,
        sessionID: ids.decode(request.sessionID),
        directory: location.directory,
      };
    }
    for (const [id, { native, location }] of this.#forms) {
      yield {
        kind: "form",
        id,
        sessionID: native,
        directory: location.directory,
      };
    }
  }
  #acceptLive(location: Location | undefined, input: Unlocated): void {
    const { kind, raw } = input;
    const key = `${kind}:${raw.id}`;
    const previous = kind === "permission"
      ? this.#permissions.get(raw.id)
      : this.#forms.get(raw.id);
    if (
      !location && previous &&
      ("native" in previous
          ? previous.native
          : ids.decode(previous.request.sessionID)) === raw.sessionID
    ) {
      location = previous.location;
    }
    if (!location) {
      if (raw.sessionID !== "global") {
        this.#unlocated.set(key, input);
        const id = ids.encode(raw.sessionID);
        if (kind === "permission") {
          this.needsLocation(id, {
            op: "permission.upsert",
            request: this.#permissionValue(input.raw, undefined),
          });
        } else {
          const { request, question } = this.#formValues(input.raw, "");
          this.needsLocation(id, { op: "form.upsert", request });
          if (question) {
            this.needsLocation(id, {
              op: "question.upsert",
              request: question,
            });
          }
        }
      }
      return;
    }
    this.#unlocated.delete(key);
    if (kind === "permission") this.#permission(location, input.raw);
    else this.#form(location, input.raw);
    this.routed({
      id: raw.id,
      kind,
      sessionID: raw.sessionID,
      directory: location.directory,
    });
    if (kind === "form") this.#notify();
  }
  async #shellDetail(
    pending: {
      request: PermissionRequest;
      location: Location;
      source?: NativePermission["source"];
    },
    signal?: AbortSignal,
  ): Promise<void> {
    const source = pending.source!;
    const message = await this.readClient().read(
      (api) =>
        api.session.message.get({
          sessionID: ids.decode(pending.request.sessionID),
          messageID: source.messageID,
        }, { signal }),
      signal,
      "interactive",
    );
    const tool = message.type === "assistant"
      ? message.content.find((part) =>
        part.type === "tool" && part.id === source.id
      )
      : undefined;
    const input = tool?.type === "tool" ? record(tool.state.input) : {};
    signal?.throwIfAborted();
    if (
      this.#permissions.get(pending.request.id) !== pending ||
      typeof input.command !== "string"
    ) return;
    pending.request = {
      ...pending.request,
      detail: {
        kind: "bash",
        command: input.command,
        ...(typeof input.cwd === "string" ? { cwd: input.cwd } : {}),
      },
    };
    this.changed(pending.request.sessionID, {
      op: "permission.upsert",
      request: pending.request,
    });
  }
  async #answer(
    id: string,
    answer?: FormAnswer,
    message?: string,
    operation?: ActionOperation,
  ): Promise<void> {
    const pending = this.#forms.get(id);
    if (!pending) return this.#requireSettlement("form", id);
    const target = { sessionID: pending.native, formID: id };
    const options = pending.native === "global"
      ? {
        headers: {
          "x-opencode-directory": encodeURIComponent(
            pending.location.directory,
          ),
        },
      }
      : undefined;
    try {
      await this.client().effect(
        (api) =>
          answer === undefined
            ? api.session.form.cancel({
              ...target,
              ...(message !== undefined ? { message } : {}),
            }, options)
            : api.session.form.reply({ ...target, answer }, options),
        operation,
      );
    } catch (error) {
      if (
        !["FormNotFoundError", "FormAlreadySettledError"].includes(
          errorTag(error) ?? "",
        )
      ) throw error;
      // Only a successful inventory can retire a stale/settled form. A failed
      // inventory leaves the retained draft and pending authority untouched.
      const rows = await this.client().read(
        (api) => api.form.list({ location: pending.location }),
        operation?.signal,
        "interactive",
      );
      if (rows.data.some((row) => row.id === id)) throw error;
    }
    this.settle("form", id, pending.native);
  }
  #requireSettlement(kind: "permission" | "form", id: string): void {
    if (this.settled(kind, id)) return;
    const reason =
      "The pending request is not currently available. No reply was sent.";
    throw new OperationFailure(
      "unavailable",
      "pending-input.unavailable",
      new Error(reason),
      { reason },
    );
  }
  /** Explicit native settlement does not depend on the availability of another inventory. */
  settle(kind: "permission" | "form", id: string, native?: string): void {
    const key = `${kind}:${id}`;
    const existing = kind === "permission"
      ? this.#permissions.get(id)?.request.sessionID
      : this.#forms.get(id)?.native;
    const waiting = this.#unlocated.get(key);
    const owner = waiting?.raw.sessionID ??
      (existing && kind === "permission" ? ids.decode(existing) : existing);
    if (native && owner && owner !== native) return;
    this.#settled.add(key);
    this.#unlocated.delete(key);
    if (waiting && owner && !existing) {
      const sessionID = ids.encode(owner);
      if (waiting.kind === "permission") {
        this.needsLocation(sessionID, {
          op: "permission.remove",
          requestID: id,
          sessionID,
        });
      } else {
        this.needsLocation(sessionID, { op: "form.remove", requestID: id });
        if (this.#formValues(waiting.raw, "").question) {
          this.needsLocation(sessionID, {
            op: "question.remove",
            requestID: id,
            sessionID,
          });
        }
      }
    }
    this.#remove(kind, id);
  }
  /** Loaded-directory absence retires routing ownership, not native settlement.
   * A reloaded directory may report the same still-unresolved request later. */
  retainLocations(directories: ReadonlySet<string>): void {
    for (const [id, pending] of this.#permissions) {
      if (!directories.has(pending.location.directory)) {
        this.#remove("permission", id);
      }
    }
    for (const [id, pending] of this.#forms) {
      if (!directories.has(pending.location.directory)) {
        this.#remove("form", id);
      }
    }
  }
  /** Retain form payload and renderer identity, not fresh attention authority. */
  uncertain(preserve: ReadonlySet<string> = new Set()): void {
    let changed = false;
    for (const pending of this.#forms.values()) {
      if (preserve.has(pending.request.id)) continue;
      if (pending.request.fresh === false) continue;
      pending.request = { ...pending.request, fresh: false };
      const { owner } = pending.request;
      if (owner.kind === "session") {
        this.changed(owner.sessionID, {
          op: "form.upsert",
          request: pending.request,
        });
      } else {
        this.changedLocation({
          directory: owner.directory,
          upsert: [formFact(pending.request)],
        });
      }
      changed = true;
    }
    if (changed) this.#notify();
  }
  #remove(kind: "permission" | "form", id: string): void {
    if (kind === "permission") {
      const pending = this.#permissions.get(id);
      if (!pending) return;
      this.#permissions.delete(id);
      this.routed({
        id,
        kind,
        sessionID: ids.decode(pending.request.sessionID),
        directory: pending.location.directory,
      }, true);
      this.changed(pending.request.sessionID, {
        op: "permission.remove",
        requestID: id,
        sessionID: pending.request.sessionID,
      });
      return;
    }
    const pending = this.#forms.get(id);
    if (!pending) return;
    this.#forms.delete(id);
    this.routed({
      id,
      kind,
      sessionID: pending.native,
      directory: pending.location.directory,
    }, true);
    if (pending.request.owner.kind === "session") {
      this.changed(pending.request.owner.sessionID, {
        op: "form.remove",
        requestID: id,
      });
    } else {
      this.changedLocation({
        directory: pending.location.directory,
        remove: [id],
      });
    }
    if (pending.question) {
      this.changed(pending.question.sessionID, {
        op: "question.remove",
        requestID: id,
        sessionID: pending.question.sessionID,
      });
    }
    this.#notify();
  }
  /** Local replies and stream settlements share authority over all later snapshots. */
  settled(kind: "permission" | "form", id: string): boolean {
    return this.#settled.has(`${kind}:${id}`);
  }
  retireSession(native: string): void {
    for (const { kind, raw } of this.#unlocated.values()) {
      if (raw.sessionID === native) this.settle(kind, raw.id, native);
    }
    for (const [id, pending] of this.#permissions) {
      if (ids.decode(pending.request.sessionID) === native) {
        this.settle("permission", id, native);
      }
    }
    for (const [id, pending] of this.#forms) {
      if (pending.native === native) this.settle("form", id, native);
    }
  }
  replace(
    location: Location,
    permissions: readonly NativePermission[],
    forms: readonly NativeForm[],
  ): void {
    this.replacePermissions(location, permissions);
    this.replaceForms(location, forms);
  }
  replacePermissions(
    location: Location,
    permissions: readonly NativePermission[],
    preserve: ReadonlySet<string> = new Set(),
  ): void {
    for (const [key, value] of this.#permissions) {
      if (
        value.location.directory === location.directory &&
        !preserve.has(key) &&
        !permissions.some((x) => x.id === key)
      ) {
        this.settle("permission", key, ids.decode(value.request.sessionID));
      }
    }
    for (const raw of permissions) {
      if (!preserve.has(raw.id)) this.#permission(location, raw);
    }
  }
  /** Events and full inventories converge before any attention count is exposed. */
  acceptPermission(location: Location | undefined, value: unknown): boolean {
    const raw = record(value);
    if (
      typeof raw.id !== "string" || this.settled("permission", raw.id) ||
      typeof raw.sessionID !== "string" ||
      typeof raw.action !== "string" || !Array.isArray(raw.resources) ||
      !raw.resources.every((resource) => typeof resource === "string")
    ) return false;
    this.#acceptLive(location, {
      kind: "permission",
      raw: raw as NativePermission,
    });
    return true;
  }
  #permission(location: Location, raw: NativePermission): void {
    if (this.settled("permission", raw.id)) return;
    const waiting = this.#unlocated.get(`permission:${raw.id}`);
    if (
      waiting?.kind === "permission" && waiting.raw.sessionID === raw.sessionID
    ) {
      this.#unlocated.delete(`permission:${raw.id}`);
      raw = waiting.raw;
    }
    const request = this.#permissionValue(raw, location.directory);
    const previous = this.#permissions.get(raw.id);
    if (
      request.detail.kind === "generic" &&
      previous?.request.detail.kind === "bash" &&
      previous.source?.id === raw.source?.id &&
      previous.source?.messageID === raw.source?.messageID
    ) request.detail = previous.request.detail;
    if (
      previous && previous.request.sessionID === request.sessionID &&
      previous.source?.id === raw.source?.id &&
      previous.source?.messageID === raw.source?.messageID
    ) {
      previous.request = request;
      previous.location = location;
      previous.source = raw.source;
    } else {this.#permissions.set(raw.id, {
        request,
        location,
        source: raw.source,
      });}
    this.observed(request.sessionID, raw.id, structuredClone(raw));
    this.changed(request.sessionID, { op: "permission.upsert", request });
  }

  #permissionValue(
    raw: NativePermission,
    directory: string | undefined,
  ): PermissionRequest {
    const files = mapFileDiffs(raw.metadata?.files).map((file) => ({
      ...file,
      ...(file.path && directory
        ? { path: resolve(directory, file.path) }
        : {}),
    }));
    return {
      id: raw.id,
      sessionID: ids.encode(raw.sessionID),
      kind: raw.action === "shell" ? "bash" : raw.action,
      title: raw.message ?? (raw.action === "shell" ? "bash" : raw.action),
      patterns: [...raw.resources],
      alwaysPatterns: [...raw.save ?? []],
      options: permissionOptions,
      detail:
        raw.action === "shell" && typeof raw.metadata?.command === "string"
          ? {
            kind: "bash",
            command: raw.metadata.command,
            ...(typeof raw.metadata?.cwd === "string"
              ? { cwd: raw.metadata.cwd }
              : {}),
          }
          : files.length
          ? { kind: "edit", files }
          : {
            kind: "generic",
            summary: raw.message ?? raw.resources.join(", "),
          },
      ...(raw.source ? { toolCall: raw.source.id } : {}),
      time: this.#permissions.get(raw.id)?.request.time ?? Date.now(),
    };
  }
  replaceForms(
    location: Location,
    forms: readonly NativeForm[],
    preserve: ReadonlySet<string> = new Set(),
  ): void {
    for (const [key, value] of this.#forms) {
      if (
        value.location.directory === location.directory &&
        !preserve.has(key) &&
        !forms.some((x) => x.id === key)
      ) {
        this.settle("form", key, value.native);
      }
    }
    for (const raw of forms) {
      if (!preserve.has(raw.id)) this.#form(location, raw);
    }
    this.#notify();
  }
  acceptForm(location: Location | undefined, value: unknown): boolean {
    const raw = record(value);
    if (
      typeof raw.id !== "string" || this.settled("form", raw.id) ||
      typeof raw.sessionID !== "string" ||
      !Array.isArray(raw.fields) ||
      !raw.fields.every((value) =>
        typeof record(value).key === "string" &&
        typeof record(value).type === "string"
      )
    ) return false;
    this.#acceptLive(location, { kind: "form", raw: raw as NativeForm });
    return true;
  }
  #form(location: Location, raw: NativeForm): void {
    if (this.settled("form", raw.id)) return;
    const waiting = this.#unlocated.get(`form:${raw.id}`);
    if (waiting?.kind === "form" && waiting.raw.sessionID === raw.sessionID) {
      this.#unlocated.delete(`form:${raw.id}`);
      raw = waiting.raw;
    }
    const { request, question } = this.#formValues(raw, location.directory);
    const previous = this.#forms.get(raw.id);
    this.#forms.set(raw.id, {
      request,
      native: raw.sessionID,
      location,
      ...(question ? { question } : {}),
    });
    if (request.owner.kind === "session") {
      this.observed(request.owner.sessionID, raw.id, structuredClone(raw));
      this.changed(request.owner.sessionID, { op: "form.upsert", request });
    } else {
      if (
        previous?.request.owner.kind === "location" &&
        previous.location.directory !== location.directory
      ) {
        this.changedLocation({
          directory: previous.location.directory,
          remove: [raw.id],
        });
      }
      this.changedLocation({
        directory: location.directory,
        upsert: [formFact(request)],
      });
    }
    if (previous?.question && !question) {
      this.changed(previous.question.sessionID, {
        op: "question.remove",
        requestID: raw.id,
        sessionID: previous.question.sessionID,
      });
    }
    if (question) {
      this.changed(question.sessionID, {
        op: "question.upsert",
        request: question,
      });
    }
  }

  #formValues(raw: NativeForm, directory: string) {
    const fields = raw.fields.map((field) =>
      field.type === "number" || field.type === "integer"
        ? {
          ...field,
          ...(field.minimum === undefined
            ? {}
            : { minimum: Number(field.minimum) }),
          ...(field.maximum === undefined
            ? {}
            : { maximum: Number(field.maximum) }),
          ...(field.default === undefined
            ? {}
            : { default: Number(field.default) }),
        } as import("@otk/protocol").FormField
        : structuredClone(field)
    );
    const request: FormRequest = {
      id: raw.id,
      owner: raw.sessionID === "global"
        ? { kind: "location", directory }
        : { kind: "session", sessionID: ids.encode(raw.sessionID) },
      directory,
      title: raw.title,
      fields,
    };
    const compatible = raw.metadata?.kind === "question" &&
      raw.sessionID !== "global" &&
      fields.every((field, index) =>
        field.key === `q${index}` &&
        (field.type === "string" || field.type === "multiselect") &&
        !field.hidden && !field.when?.length
      );
    const question: import("@otk/protocol").QuestionRequest | undefined =
      compatible
        ? {
          id: raw.id,
          sessionID: ids.encode(raw.sessionID),
          questions: fields.map((field) => {
            if (
              field.type !== "string" && field.type !== "multiselect"
            ) {
              throw new Error("Invalid question projection");
            }
            return {
              header: field.title,
              text: field.description ?? field.title ?? field.key,
              options: (field.options ?? []).map((o) => ({
                label: o.label,
                description: o.description,
              })),
              multiple: field.type === "multiselect",
              custom: !!field.custom,
            };
          }),
        }
        : undefined;
    if (question) request.presentation = "question";
    return { request, question };
  }
  clear(): void {
    this.#unlocated.clear();
    this.#permissions.clear();
    this.#forms.clear();
    this.#settled.clear();
    this.#notify();
  }
  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}
