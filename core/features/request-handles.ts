// SPDX-License-Identifier: LGPL-3.0-only
import { parseJson } from "@otk/json";
import {
  type ContentOp,
  type FormRequest,
  OperationFailure,
} from "@otk/protocol";
import { createHmac, randomBytes } from "node:crypto";
import type { InstancePublication } from "../index/ownership.ts";
import type { InstanceRegistry } from "../instances.ts";
import type { RpcContext, SessionTarget } from "../ws/registry.ts";

type Kind = "permission" | "question" | "form";
const prefix = "otk-request:";
type Witness = Pick<InstancePublication, "instanceID" | "generation">;

/** Decode the native request target from a persisted admitted handle.
 * Used only during recovery of already-dispatched receipts after restart,
 * when the ephemeral HMAC key and instance generation have rotated. */
export function admittedHandleTarget(
  kind: Kind,
  handle: string,
): { id: string; instance?: string } | undefined {
  if (!handle) return undefined;
  if (!handle.startsWith(prefix)) return { id: handle };
  const sep = handle.indexOf(":", prefix.length);
  if (sep < 0) return undefined;
  try {
    const tuple = parseJson(handle.slice(sep + 1));
    if (!Array.isArray(tuple) || tuple.length !== 4) return undefined;
    const [instance, generation, scope, id] = tuple;
    if (
      typeof instance !== "string" || !instance ||
      typeof generation !== "number" ||
      scope !== kind ||
      typeof id !== "string" || !id
    ) return undefined;
    return { id, instance };
  } catch {
    return undefined;
  }
}

/** Opaque to clients; an instance generation pins the native target. Native
 * adapters remain authoritative about whether the exact input is still pending.
 * The existing singleton IDs remain byte-for-byte unchanged. */
export class RequestHandles {
  #key = randomBytes(32);
  #sessions = new Map<string, string>();
  constructor(readonly instances: InstanceRegistry) {}

  #rememberSession(handle: string, native: string, sessionID?: string): void {
    if (!sessionID) return;
    for (const id of new Set([handle, native])) {
      if (!id) continue;
      this.#sessions.delete(id);
      this.#sessions.set(id, sessionID);
    }
    while (this.#sessions.size > 2048) {
      const oldest = this.#sessions.keys().next().value;
      if (oldest === undefined) break;
      this.#sessions.delete(oldest);
    }
  }

  /** Resolve a qualified or raw request handle back to its owning session ID. */
  sessionFor(requestID: string): string | undefined {
    return this.#sessions.get(requestID);
  }

  get qualified(): boolean {
    return this.instances.size > 1;
  }
  id(owner: Witness, kind: Kind, native: string, sessionID?: string): string {
    if (!this.qualified || this.#legacy(owner.instanceID)) {
      this.#rememberSession(native, native, sessionID);
      return native;
    }
    const key = JSON.stringify([
      owner.instanceID,
      owner.generation,
      kind,
      native,
    ]);
    const wrapped = prefix +
      createHmac("sha256", this.#key).update(key).digest("base64url") + ":" +
      key;
    this.#rememberSession(wrapped, native, sessionID);
    return wrapped;
  }
  #legacy(id: string): boolean {
    // An expandable server has already issued raw handles for the host. Keep
    // that namespace anchored there as secondary instances are admitted.
    return this.instances.expandable &&
      id === this.instances.default.descriptor.id;
  }
  observedID(owner: string | undefined, kind: Kind, native: string): string {
    const witness = owner
      ? this.instances.get(owner)?.publication()
      : undefined;
    return witness ? this.id(witness, kind, native) : native;
  }
  form(owner: Witness, request: FormRequest): FormRequest {
    const sessionID = request.owner.kind === "session"
      ? request.owner.sessionID
      : undefined;
    if (!this.qualified || this.#legacy(owner.instanceID)) {
      this.#rememberSession(request.id, request.id, sessionID);
      return request;
    }
    return {
      ...request,
      instance: owner.instanceID,
      id: this.id(owner, "form", request.id, sessionID),
      ...(request.presentation === "question" &&
          request.owner.kind === "session"
        ? { questionID: this.id(owner, "question", request.id, sessionID) }
        : {}),
    };
  }
  content(owner: Witness, event: ContentOp): ContentOp {
    if (event.op === "permission.upsert") {
      this.#rememberSession(
        event.request.id,
        event.request.id,
        event.request.sessionID,
      );
    } else if (event.op === "question.upsert") {
      this.#rememberSession(
        event.request.id,
        event.request.id,
        event.request.sessionID,
      );
    } else if (
      event.op === "form.upsert" && event.request.owner.kind === "session"
    ) {
      this.#rememberSession(
        event.request.id,
        event.request.id,
        event.request.owner.sessionID,
      );
    }
    if (!this.qualified) return event;
    switch (event.op) {
      case "permission.upsert":
        return {
          ...event,
          request: {
            ...event.request,
            id: this.id(
              owner,
              "permission",
              event.request.id,
              event.request.sessionID,
            ),
          },
        };
      case "question.upsert":
        return {
          ...event,
          request: {
            ...event.request,
            id: this.id(
              owner,
              "question",
              event.request.id,
              event.request.sessionID,
            ),
          },
        };
      case "form.upsert":
        return { ...event, request: this.form(owner, event.request) };
      case "permission.remove":
        return {
          ...event,
          requestID: this.id(owner, "permission", event.requestID),
        };
      case "question.remove":
        return {
          ...event,
          requestID: this.id(owner, "question", event.requestID),
        };
      case "form.remove":
        return { ...event, requestID: this.id(owner, "form", event.requestID) };
      default:
        return event;
    }
  }
  route(
    ctx: RpcContext,
    kind: Kind,
    handle: string,
  ): SessionTarget & { id: string; instance?: string } {
    if (!this.qualified) return { harness: ctx.harness, id: handle };
    if (this.instances.expandable && !handle.startsWith(prefix)) {
      return {
        harness: ctx.harness,
        id: handle,
        instance: this.instances.default.descriptor.id,
      };
    }
    let tuple: unknown;
    if (handle.startsWith(prefix)) {
      try {
        tuple = parseJson(
          handle.slice(handle.indexOf(":", prefix.length) + 1),
        );
      } catch { /* Reject invalid handles below. */ }
    }
    if (this.qualified && Array.isArray(tuple) && tuple.length === 4) {
      const [instance, generation, scope, id] = tuple;
      const runtime = typeof instance === "string"
        ? this.instances.get(instance)
        : undefined;
      const owner = runtime?.publication();
      if (
        runtime && owner?.active() && owner.generation === generation &&
        scope === kind && typeof id === "string" && id &&
        this.id(owner, kind, id) === handle
      ) {
        const instance = runtime.descriptor.id;
        return { ...ctx.instanceTarget(instance), id, instance };
      }
    }
    throw new OperationFailure(
      "rejected",
      "pending-input.owner",
      new Error("Invalid or retired request handle"),
      {
        reason:
          "The pending request is no longer available. No reply was sent.",
      },
    );
  }
}
