// SPDX-License-Identifier: LGPL-3.0-only
import { V2OperationFailure as OperationFailure } from "./native-failures.ts";
import type {
  AdapterCapabilities,
  LocationRequestsReport,
  RequestFact,
  RequestsReport,
  SessionID,
  StreamID,
} from "@otk/contract";
import { directoryPath } from "./contract-workspace.ts";
import { belongsToSession, type SessionLookup } from "./session-ancestry.ts";
import {
  type FormAnswer,
  type FormField,
  type FormRequest,
  type FormsCapability,
  type PendingObservation,
  type PendingReplyIdentity,
  type PermissionRequest,
  type PermissionsCapability,
  type QuestionRequest,
  type QuestionsCapability,
  samePendingReply,
} from "./pending-facts.ts";
import {
  type ActionOperation,
  callAction,
  callRead,
  errorTag,
  type OpenCodeClient,
  permissionDecision,
  permissionOptions,
  type V2Client,
} from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { mapFileDiffs, record } from "./map.ts";
import { parseJson } from "@otk/json";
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
export function locationKey(location: Location): string {
  return JSON.stringify([location.directory, location.workspaceID ?? ""]);
}
function locationFromKey(key: string): Location {
  const [directory, workspaceID] = parseJson<[string, string]>(key);
  return { directory, ...(workspaceID ? { workspaceID } : {}) };
}
type Unlocated = { kind: "permission"; raw: NativePermission } | {
  kind: "form";
  raw: NativeForm;
};
export type PendingRoute = {
  id: string;
  kind: Unlocated["kind"];
  sessionID: string;
  directory: string;
  workspaceID?: string;
};

function permissionFact(
  { sessionID, kind, options, ...request }: PermissionRequest,
  fresh?: boolean,
): RequestFact {
  return {
    ...request,
    kind: "permission",
    permissionKind: kind,
    options: [...options],
    ownerSessionID: sessionID as SessionID,
    ...(fresh !== undefined ? { fresh } : {}),
  };
}

export function questionFact(
  { sessionID, fresh, ...request }: QuestionRequest,
): RequestFact {
  return {
    ...request,
    kind: "question",
    ownerSessionID: sessionID as SessionID,
    ...(fresh !== undefined ? { fresh } : {}),
  };
}

function questionFactWithFresh(
  request: QuestionRequest,
  fresh?: boolean,
): RequestFact {
  return questionFact(
    fresh === undefined ? request : { ...request, fresh },
  );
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
          withoutOwnerSession(
            permissionFact(operation.request, operation.fresh),
          ),
        ],
      };
    }
    case "question.upsert": {
      return {
        stream,
        session,
        upsert: [
          withoutOwnerSession(
            questionFactWithFresh(operation.request, operation.fresh),
          ),
        ],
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
  #locations?: Set<string>;
  #settled = new Set<string>();
  #verifying = new Map<string, { sessionID: string; settled: boolean }>();
  #unlocated = new Map<string, Unlocated>();
  /** When each request last changed through a live event. */
  #liveAt = new Map<string, number>();
  #arrivals = 0;
  #permissions = new Map<
    string,
    {
      request: PermissionRequest;
      fresh: boolean;
      location: Location;
      source?: NativePermission["source"];
      details?: Promise<void>;
    }
  >();
  #forms = new Map<
    string,
    {
      request: FormRequest;
      fresh: boolean;
      native: string;
      location: Location;
      question?: QuestionRequest;
    }
  >();
  #listeners = new Set<() => void>();
  readonly permissions: PermissionsCapability;
  readonly forms: FormsCapability;
  readonly questions: QuestionsCapability;
  readonly contract: PendingPorts = {
    permissions: {
      list: ({ id }, call) =>
        callRead(call, async (signal) => ({
          items: (await this.permissions.listPermissions(id, signal)).map(
            (row) => permissionFact(row, this.#permissions.get(row.id)?.fresh),
          ),
        })),
      reply: ({
        requestID,
        ownerSessionID,
        optionId,
        note,
        verifySettlement,
      }, call) =>
        callAction(call, async (operation) => {
          await this.permissions.replyPermission(
            {
              requestID,
              ...(ownerSessionID ? { sessionID: ownerSessionID } : {}),
              optionId,
              message: note,
            },
            operation,
            verifySettlement,
          );
          return {};
        }),
    },
    questions: {
      list: ({ id }, call) =>
        callRead(call, async (signal) => ({
          items: (await this.questions.listQuestions(id, signal)).map((row) =>
            questionFactWithFresh(row, this.#forms.get(row.id)?.fresh)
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
    readonly entry: (id: string) =>
      | (NonNullable<ReturnType<SessionLookup>> & { directory?: string })
      | undefined,
    readonly changed: (
      sessionID: string,
      op: PendingObservation,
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
    readonly resolveLocation?: (
      nativeSessionID: string,
      signal?: AbortSignal,
    ) => Promise<Location | undefined>,
  ) {
    this.permissions = {
      pendingReply: {
        identify: (id) => {
          const row = this.#permissions.get(id);
          return row &&
            replyIdentity(id, row.request.sessionID, row.location, row.source);
        },
        observed: (identity) => this.#observedPermission(identity),
        current: (identity, signal) =>
          this.#replyPermissionInventory(identity, signal),
        terminal: (identity, signal) => this.#replyTerminal(identity, signal),
      },
      currentPermissions: (id, signal) => this.#currentPermissions(id, signal),
      listPermissions: async (id, signal, retained) => {
        ids.decode(id);
        signal?.throwIfAborted();
        for (const pending of this.#permissions.values()) {
          if (!belongsToSession(pending.request.sessionID, id, entry)) continue;
          if (!pending.fresh) continue;
          const details = this.enrichPermission(pending.request.id, signal);
          if (!details) continue;
          if (retained) void details.catch(() => {/* Optional decoration. */});
          else await details;
        }
        signal?.throwIfAborted();
        return [...this.#permissions.values()].map((x) =>
          structuredClone(x.request)
        )
          .filter((x) => belongsToSession(x.sessionID, id, entry));
      },
      replyPermission: async (input, operation, verifySettlement) => {
        let pending = this.#permissions.get(input.requestID);
        if (!pending) {
          await this.#tryLocate(
            "permission",
            input.requestID,
            operation?.signal,
          );
          pending = this.#permissions.get(input.requestID);
        }
        if (!pending) {
          return this.#requireSettlement("permission", input.requestID);
        }
        // The caller may display a root, but the request's asking identity is authoritative.
        const asking = pending.request.sessionID;
        if (verifySettlement && asking !== input.sessionID) {
          throw new OperationFailure(
            "unavailable",
            "pending-input.unavailable",
            undefined,
            { reason: "The permission belongs to a different session." },
          );
        }
        const decision = permissionDecision(input.optionId);
        const identity = verifySettlement &&
          replyIdentity(
            input.requestID,
            asking,
            pending.location,
            pending.source,
          );
        const witness = identity && { sessionID: asking, settled: false };
        const client = this.client();
        if (witness) this.#verifying.set(input.requestID, witness);
        // In native V2, feedback converts a decline into a model correction.
        const message = input.message?.trim();
        try {
          await client.effect(
            (api) =>
              api.permission.reply({
                sessionID: ids.decode(asking),
                requestID: input.requestID,
                decision,
                ...(message ? { message } : {}),
              }),
            operation,
          ).catch((error) => {
            if (
              !(error instanceof OperationFailure &&
                error.outcome === "rejected" && error.facts?.status === 404)
            ) throw error;
            // A failed POST cannot retire an identity. Its owner re-reads the inventory.
            throw new OperationFailure(
              "rejected",
              "permission.inventory-changed",
              error,
              {
                ...error.facts,
                reason: error.facts?.reason ??
                  "The native permission inventory changed.",
              },
            );
          });
          if (identity && witness) {
            if (witness.settled) return;
            if (!this.#locationLoaded(identity)) {
              // Nothing can be read there, which is not native absence.
              throw new OperationFailure(
                "unknown",
                "permission.unconfirmed",
                undefined,
              );
            }
            let offered: { raw: NativePermission } | undefined;
            try {
              offered = await this.#rawReplyPermission(
                identity,
                operation?.signal,
                client,
              );
            } catch (cause) {
              if (witness.settled) return;
              throw new OperationFailure(
                "unknown",
                "permission.unconfirmed",
                cause,
              );
            }
            if (witness.settled) return;
            // Evidence at the original location cannot answer a replacement.
            const current = this.#permissions.get(input.requestID);
            if (
              current && (current !== pending ||
                current.location.directory !== identity.directory ||
                current.location.workspaceID !== identity.workspaceID)
            ) {
              throw new OperationFailure(
                "unknown",
                "permission.unconfirmed",
                undefined,
              );
            }
            if (offered) {
              throw new OperationFailure(
                "rejected",
                "permission.still-pending",
                undefined,
                {
                  reason:
                    "The native request is still pending after the reply.",
                },
              );
            }
          }
          this.#settle("permission", input.requestID, ids.decode(asking));
        } finally {
          if (witness && this.#verifying.get(input.requestID) === witness) {
            this.#verifying.delete(input.requestID);
          }
        }
      },
    };
    this.forms = {
      list: (input = {}, signal) => {
        signal?.throwIfAborted();
        if (input.sessionID) ids.decode(input.sessionID);
        return Promise.resolve(
          [...this.#forms.values()]
            .filter((x) => !x.question)
            .map((x) => structuredClone(x.request))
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
      pendingReply: {
        identify: (id) => {
          const row = this.#forms.get(id);
          return row?.question &&
            replyIdentity(
              id,
              row.question.sessionID,
              row.location,
              row.question.toolSource && {
                id: row.question.toolSource.callID,
                messageID: row.question.toolSource.messageID,
              },
            );
        },
        current: (identity, signal) =>
          this.#replyQuestionInventory(identity, signal),
        terminal: (identity, signal) => this.#replyTerminal(identity, signal),
      },
      currentQuestion: (id, signal) => this.#currentQuestion(id, signal),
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
        let pending = this.#forms.get(id);
        if (!pending) {
          await this.#tryLocate("form", id, operation?.signal);
          pending = this.#forms.get(id);
        }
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
  async #tryLocate(
    kind: Unlocated["kind"],
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.resolveLocation) return;
    const waiting = this.#unlocated.get(`${kind}:${id}`);
    if (!waiting) return;
    const location = await this.resolveLocation(waiting.raw.sessionID, signal);
    if (location) this.locateOwner(ids.encode(waiting.raw.sessionID), location);
  }
  #observedPermission(identity: PendingReplyIdentity) {
    const row = this.#permissions.get(identity.requestID);
    if (!row || !row.fresh) return;
    const route = replyIdentity(
      row.request.id,
      row.request.sessionID,
      row.location,
      row.source,
    );
    if (samePendingReply(route, identity)) return structuredClone(row.request);
  }
  async #replyPermissionInventory(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<PermissionRequest | undefined> {
    const since = this.arrivals;
    const result = await this.#rawReplyPermission(identity, signal);
    if (!result) return;
    this.#acceptInventory(
      result.location,
      { kind: "permission", raw: result.raw },
      since,
    );
    const row = this.#permissions.get(identity.requestID);
    return row?.request.sessionID === identity.sessionID
      ? row.request
      : undefined;
  }
  /** Every loaded location of a directory, plain or in a workspace. */
  #loadedLocations(directory: string): Location[] {
    if (!this.#locations) return [{ directory }];
    return [...this.#locations].map(locationFromKey).filter((location) =>
      location.directory === directory
    );
  }
  #locationLoaded({ directory, workspaceID }: Location): boolean {
    return !this.#locations ||
      this.#locations.has(locationKey({ directory, workspaceID }));
  }
  async #rawReplyPermission(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
    client = this.client(),
  ) {
    const { requestID, sessionID, directory, workspaceID, tool } = identity;
    const location = { directory, ...(workspaceID ? { workspaceID } : {}) };
    this.#assertCurrentClient(client, signal);
    const locations = this.#locations;
    if (!this.#locationLoaded(identity)) return;
    const { data } = await client.read(
      (api) => api.permission.request.list({ location }, { signal }),
      signal,
      "control",
    );
    this.#assertCurrentClient(client, signal);
    if (locations !== this.#locations) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "The native permission locations changed during the read." },
      );
    }
    const raw = data.find((row) =>
      row.id === requestID &&
      row.sessionID === ids.decode(sessionID) &&
      (!tool ||
        row.source?.id === tool.callID &&
          row.source.messageID === tool.messageID)
    );
    return raw && { location, raw };
  }
  async #replyQuestionInventory(
    identity: PendingReplyIdentity,
    signal?: AbortSignal,
  ): Promise<true | undefined> {
    const { requestID, sessionID, directory, workspaceID, tool } = identity;
    const location = { directory, ...(workspaceID ? { workspaceID } : {}) };
    const client = this.client();
    const since = this.arrivals;
    const { data } = await client.read(
      (api) => api.form.list({ location }, { signal }),
      signal,
      "control",
    );
    this.#assertCurrentClient(client, signal);
    const raw = data.find((row) => {
      const source = record(row.metadata?.tool);
      return row.id === requestID && row.sessionID === ids.decode(sessionID) &&
        row.metadata?.kind === "question" &&
        (!tool ||
          source.id === tool.callID && source.messageID === tool.messageID);
    });
    if (!raw) return;
    this.#acceptInventory(location, { kind: "form", raw }, since);
    return this.#forms.get(requestID)?.question?.sessionID === sessionID
      ? true
      : undefined;
  }
  #assertCurrentClient(client: V2Client, signal?: AbortSignal): void {
    signal?.throwIfAborted();
    if (client !== this.client()) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "The native connection changed during the read." },
      );
    }
  }
  async #replyTerminal(identity: PendingReplyIdentity, signal?: AbortSignal) {
    const { tool, sessionID } = identity;
    if (!tool) return;
    const client = this.client();
    const message = await client.read(
      (api) =>
        api.session.message.get({
          sessionID: ids.decode(sessionID),
          messageID: tool.messageID,
        }, { signal }),
      signal,
      "control",
    ).catch((error) => {
      if (
        errorTag(error) === "MessageNotFoundError" ||
        errorTag(error) === "SessionNotFoundError"
      ) return;
      throw error;
    });
    this.#assertCurrentClient(client, signal);
    if (message?.type !== "assistant" || message.id !== tool.messageID) return;
    const matches = message.content.filter((row) =>
      row.type === "tool" && row.id === tool.callID
    );
    const part = matches.length === 1 ? matches[0] : undefined;
    const status = part?.type === "tool" ? part.state.status : undefined;
    return status === "completed" || status === "error" ? status : undefined;
  }
  async #currentQuestion(id: string, signal?: AbortSignal): Promise<boolean> {
    const pending = this.#forms.get(id);
    if (!pending?.question) return false;
    const client = this.client();
    const { data } = await client.read(
      (api) => api.form.list({ location: pending.location }, { signal }),
      signal,
      "control",
    );
    signal?.throwIfAborted();
    if (client !== this.client()) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "The native connection changed during the read." },
      );
    }
    if (
      !data.some((row) => row.id === id && row.sessionID === pending.native)
    ) {
      if (this.#forms.get(id) === pending) {
        this.settle("form", id, pending.native);
      }
      return false;
    }
    const current = this.#forms.get(id);
    return !!current?.question && current.native === pending.native;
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
    for (const { request, fresh } of this.#permissions.values()) {
      if (owners.has(request.sessionID)) {
        this.changed(request.sessionID, {
          op: "permission.upsert",
          request,
          fresh,
        });
      }
    }
    for (const { request, question, fresh } of this.#forms.values()) {
      if (question) {
        if (owners.has(question.sessionID)) {
          this.changed(question.sessionID, {
            op: "question.upsert",
            request: question,
            fresh,
          });
        }
      } else if (
        request.owner.kind === "session" &&
        owners.has(request.owner.sessionID)
      ) {
        this.changed(request.owner.sessionID, { op: "form.upsert", request });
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
      if (question) {
        if (question.sessionID === id) views.question.push(question.id);
      } else if (
        request.owner.kind === "session" && request.owner.sessionID === id
      ) {
        views.form.push(request.id);
      }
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
        ...(location.workspaceID !== undefined
          ? { workspaceID: location.workspaceID }
          : {}),
      };
    }
    for (const [id, { native, location }] of this.#forms) {
      yield {
        kind: "form",
        id,
        sessionID: native,
        directory: location.directory,
        ...(location.workspaceID !== undefined
          ? { workspaceID: location.workspaceID }
          : {}),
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
            fresh: true,
          });
        } else {
          const { request, question } = this.#formValues(input.raw, "");
          if (question) {
            this.needsLocation(id, {
              op: "question.upsert",
              request: { ...question, fresh: true },
              fresh: true,
            });
          } else {
            this.needsLocation(id, {
              op: "form.upsert",
              request: { ...request, fresh: true },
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
      ...(location.workspaceID !== undefined
        ? { workspaceID: location.workspaceID }
        : {}),
    });
    if (kind === "form") this.#notify();
  }
  async #shellDetail(
    pending: {
      request: PermissionRequest;
      fresh: boolean;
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
      fresh: pending.fresh,
    });
  }
  async #answer(
    id: string,
    answer?: FormAnswer,
    message?: string,
    operation?: ActionOperation,
  ): Promise<void> {
    let pending = this.#forms.get(id);
    if (!pending) {
      await this.#tryLocate("form", id, operation?.signal);
      pending = this.#forms.get(id);
    }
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
    this.#settle(kind, id, native, true);
  }
  #settle(
    kind: "permission" | "form",
    id: string,
    native?: string,
    observed = false,
  ): void {
    const key = `${kind}:${id}`;
    const existing = kind === "permission"
      ? this.#permissions.get(id)?.request.sessionID
      : this.#forms.get(id)?.native;
    const waiting = this.#unlocated.get(key);
    const owner = waiting?.raw.sessionID ??
      (existing && kind === "permission" ? ids.decode(existing) : existing);
    if (native && owner && owner !== native) return;
    const witness = observed && kind === "permission" &&
      this.#verifying.get(id);
    if (witness && (native ?? owner) === ids.decode(witness.sessionID)) {
      witness.settled = true;
    }
    this.#settled.add(key);
    this.#unlocated.delete(key);
    this.#liveAt.delete(key);
    if (waiting && owner && !existing) {
      const sessionID = ids.encode(owner);
      if (waiting.kind === "permission") {
        this.needsLocation(sessionID, {
          op: "permission.remove",
          requestID: id,
          sessionID,
        });
      } else {
        if (this.#formValues(waiting.raw, "").question) {
          this.needsLocation(sessionID, {
            op: "question.remove",
            requestID: id,
            sessionID,
          });
        } else {
          this.needsLocation(sessionID, { op: "form.remove", requestID: id });
        }
      }
    }
    this.#remove(kind, id);
  }
  /** Loaded-directory absence retires routing ownership, not native settlement.
   * A reloaded directory may report the same still-unresolved request later. */
  retainLocations(locations: ReadonlySet<string>): void {
    this.#locations = new Set(locations);
    for (const [id, pending] of this.#permissions) {
      if (!locations.has(locationKey(pending.location))) {
        this.#remove("permission", id);
      }
    }
    for (const [id, pending] of this.#forms) {
      if (!locations.has(locationKey(pending.location))) {
        this.#remove("form", id);
      }
    }
  }
  /** A location with a pending request stays readable, so a verified reply
   * can never mistake an unread location for native absence. */
  #registerLocation(location: Location): void {
    this.#locations?.add(locationKey(location));
  }
  /** Retain pending payload and renderer identity, not fresh reply authority. */
  uncertain(
    preserve: ReadonlySet<string> = new Set(),
    preservePermissions: ReadonlySet<string> = new Set(),
    failedLocations?: {
      permission: ReadonlySet<string>;
      form: ReadonlySet<string>;
    },
  ): void {
    for (const pending of this.#permissions.values()) {
      const id = pending.request.id;
      if (preservePermissions.has(id)) continue;
      if (
        failedLocations &&
        !failedLocations.permission.has(locationKey(pending.location))
      ) continue;
      if (!pending.fresh) continue;
      pending.fresh = false;
      this.changed(pending.request.sessionID, {
        op: "permission.upsert",
        request: pending.request,
        fresh: false,
      });
    }
    let changed = false;
    for (const pending of this.#forms.values()) {
      if (preserve.has(pending.request.id)) continue;
      if (
        failedLocations &&
        !failedLocations.form.has(locationKey(pending.location))
      ) continue;
      if (!pending.fresh) continue;
      pending.fresh = false;
      pending.request = { ...pending.request, fresh: false };
      if (pending.question) {
        pending.question = { ...pending.question, fresh: false };
        this.changed(pending.question.sessionID, {
          op: "question.upsert",
          request: pending.question,
          fresh: false,
        });
      } else if (pending.request.owner.kind === "session") {
        this.changed(pending.request.owner.sessionID, {
          op: "form.upsert",
          request: pending.request,
        });
      } else {
        this.changedLocation({
          directory: pending.request.owner.directory,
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
        ...(pending.location.workspaceID !== undefined
          ? { workspaceID: pending.location.workspaceID }
          : {}),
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
      ...(pending.location.workspaceID !== undefined
        ? { workspaceID: pending.location.workspaceID }
        : {}),
    }, true);
    if (pending.question) {
      this.changed(pending.question.sessionID, {
        op: "question.remove",
        requestID: id,
        sessionID: pending.question.sessionID,
      });
    } else if (pending.request.owner.kind === "session") {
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
    this.#notify();
  }
  /** Local replies and stream settlements share authority over all later snapshots. */
  settled(kind: "permission" | "form", id: string): boolean {
    return this.#settled.has(`${kind}:${id}`);
  }
  retireSession(native: string): void {
    for (const { kind, raw } of this.#unlocated.values()) {
      if (raw.sessionID === native) this.#settle(kind, raw.id, native);
    }
    for (const [id, pending] of this.#permissions) {
      if (ids.decode(pending.request.sessionID) === native) {
        this.#settle("permission", id, native);
      }
    }
    for (const [id, pending] of this.#forms) {
      if (pending.native === native) this.settle("form", id, native);
    }
  }
  /** Take before an inventory read: a request that arrives later is newer. */
  get arrivals(): number {
    return this.#arrivals;
  }
  #receiveLive(location: Location | undefined, input: Unlocated): void {
    this.#liveAt.set(`${input.kind}:${input.raw.id}`, ++this.#arrivals);
    this.#acceptLive(location, input);
  }
  #changedSince(since: number, kind: Unlocated["kind"], id: string): boolean {
    return (this.#liveAt.get(`${kind}:${id}`) ?? 0) > since;
  }
  /** Every inventory row enters here. A live change after the read began is
   * newer: the row can only supply a location that request still lacks. */
  #acceptInventory(location: Location, input: Unlocated, since: number): void {
    const { kind, raw } = input;
    if (this.#changedSince(since, kind, raw.id)) {
      const waiting = this.#unlocated.get(`${kind}:${raw.id}`);
      if (waiting?.raw.sessionID === raw.sessionID) {
        this.#acceptLive(location, waiting);
      }
      return;
    }
    if (kind === "permission") this.#permission(location, raw);
    else this.#form(location, raw);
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
    since = Infinity,
  ): void {
    const scope = locationKey(location);
    for (const [key, value] of this.#permissions) {
      if (
        locationKey(value.location) === scope &&
        !preserve.has(key) &&
        !permissions.some((x) => x.id === key)
      ) {
        this.#remove("permission", key);
      }
    }
    for (const raw of permissions) {
      if (preserve.has(raw.id)) continue;
      this.#acceptInventory(location, { kind: "permission", raw }, since);
    }
  }
  async #currentPermissions(
    id: string,
    signal?: AbortSignal,
  ): Promise<PermissionRequest[]> {
    ids.decode(id);
    const locations = new Map<string, Location>();
    const before = new Map(this.#permissions);
    const since = this.arrivals;
    const directory = this.entry(id)?.directory;
    const active = this.#locations;
    if (directory) {
      for (const location of this.#loadedLocations(directory)) {
        locations.set(locationKey(location), location);
      }
    }
    for (const { request, location } of before.values()) {
      if (belongsToSession(request.sessionID, id, this.entry)) {
        locations.set(locationKey(location), location);
      }
    }
    const client = this.client();
    const inventories = await Promise.all(
      [...locations.values()].map(async (location) => ({
        location,
        rows: (await client.read(
          (api) => api.permission.request.list({ location }, { signal }),
          signal,
          "control",
        )).data,
      })),
    );
    signal?.throwIfAborted();
    if (client !== this.client() || active !== this.#locations) {
      throw new OperationFailure(
        "unavailable",
        "native.unavailable",
        undefined,
        { reason: "The native connection changed during the read." },
      );
    }
    const current = new Set<string>();
    for (const { location, rows } of inventories) {
      const scope = locationKey(location);
      const offered = new Set(rows.map((row) => row.id));
      for (const [key, pending] of before) {
        if (
          locationKey(pending.location) === scope &&
          this.#permissions.get(key) === pending && !offered.has(key) &&
          !this.#changedSince(since, "permission", key)
        ) {
          this.#remove("permission", key);
        }
      }
      for (const row of rows) {
        this.#acceptInventory(
          location,
          { kind: "permission", raw: row },
          since,
        );
        current.add(row.id);
      }
    }
    return (await this.permissions.listPermissions(id, signal)).filter((row) =>
      current.has(row.id)
    );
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
    this.#receiveLive(location, {
      kind: "permission",
      raw: raw as NativePermission,
    });
    return true;
  }
  #permission(location: Location, raw: NativePermission): void {
    if (this.settled("permission", raw.id)) return;
    this.#registerLocation(location);
    const waiting = this.#unlocated.get(`permission:${raw.id}`);
    if (
      waiting?.kind === "permission" && waiting.raw.sessionID === raw.sessionID
    ) {
      this.#unlocated.delete(`permission:${raw.id}`);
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
      previous.fresh = true;
      previous.location = location;
      previous.source = raw.source;
    } else {
      this.#permissions.set(raw.id, {
        request,
        fresh: true,
        location,
        source: raw.source,
      });
    }
    this.observed(request.sessionID, raw.id, structuredClone(raw));
    this.changed(request.sessionID, {
      op: "permission.upsert",
      request,
      fresh: true,
    });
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
    since = Infinity,
  ): void {
    const scope = locationKey(location);
    for (const [key, value] of this.#forms) {
      if (
        locationKey(value.location) === scope &&
        !preserve.has(key) &&
        !forms.some((x) => x.id === key)
      ) {
        this.#remove("form", key);
      }
    }
    for (const raw of forms) {
      if (preserve.has(raw.id)) continue;
      this.#acceptInventory(location, { kind: "form", raw }, since);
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
    this.#receiveLive(location, { kind: "form", raw: raw as NativeForm });
    return true;
  }
  #form(location: Location, raw: NativeForm): void {
    if (this.settled("form", raw.id)) return;
    this.#registerLocation(location);
    const waiting = this.#unlocated.get(`form:${raw.id}`);
    if (waiting?.kind === "form" && waiting.raw.sessionID === raw.sessionID) {
      this.#unlocated.delete(`form:${raw.id}`);
    }
    const { request, question } = this.#formValues(raw, location.directory);
    const freshRequest: FormRequest = { ...request, fresh: true };
    const freshQuestion: QuestionRequest | undefined = question
      ? { ...question, fresh: true }
      : undefined;
    const previous = this.#forms.get(raw.id);
    this.#forms.set(raw.id, {
      request: freshRequest,
      fresh: true,
      native: raw.sessionID,
      location,
      ...(freshQuestion ? { question: freshQuestion } : {}),
    });
    if (freshRequest.owner.kind === "session") {
      this.observed(freshRequest.owner.sessionID, raw.id, structuredClone(raw));
    }
    if (freshQuestion) {
      if (previous && !previous.question) {
        if (previous.request.owner.kind === "session") {
          this.changed(previous.request.owner.sessionID, {
            op: "form.remove",
            requestID: raw.id,
          });
        } else {
          this.changedLocation({
            directory: previous.location.directory,
            remove: [raw.id],
          });
        }
      }
      this.changed(freshQuestion.sessionID, {
        op: "question.upsert",
        request: freshQuestion,
        fresh: true,
      });
    } else {
      if (previous?.question) {
        this.changed(previous.question.sessionID, {
          op: "question.remove",
          requestID: raw.id,
          sessionID: previous.question.sessionID,
        });
      }
      if (freshRequest.owner.kind === "session") {
        this.changed(freshRequest.owner.sessionID, {
          op: "form.upsert",
          request: freshRequest,
        });
      } else {
        if (
          previous && !previous.question &&
          previous.request.owner.kind === "location" &&
          previous.location.directory !== location.directory
        ) {
          this.changedLocation({
            directory: previous.location.directory,
            remove: [raw.id],
          });
        }
        this.changedLocation({
          directory: location.directory,
          upsert: [formFact(freshRequest)],
        });
      }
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
        } as FormField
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
    const source = record(raw.metadata?.tool);
    const question: QuestionRequest | undefined = compatible
      ? {
        id: raw.id,
        sessionID: ids.encode(raw.sessionID),
        ...(typeof source.id === "string" && source.id &&
            typeof source.messageID === "string" && source.messageID
          ? { toolSource: { callID: source.id, messageID: source.messageID } }
          : {}),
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
    return { request, question };
  }
  clear(): void {
    this.#locations = undefined;
    this.#verifying.clear();
    this.#unlocated.clear();
    this.#liveAt.clear();
    this.#permissions.clear();
    this.#forms.clear();
    this.#settled.clear();
    this.#notify();
  }
  #notify(): void {
    for (const listener of this.#listeners) listener();
  }
}

function replyIdentity(
  id: string,
  sessionID: string,
  location: Location,
  source?: { id: string; messageID: string },
): PendingReplyIdentity {
  return {
    requestID: id,
    sessionID,
    ...location,
    ...(source?.id && source.messageID
      ? { tool: { callID: source.id, messageID: source.messageID } }
      : {}),
  };
}
