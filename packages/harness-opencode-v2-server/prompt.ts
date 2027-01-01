// SPDX-License-Identifier: LGPL-3.0-only
import type { RequestOrigin } from "./native-operation.ts";
import type {
  PromptDeliveryFact,
  SessionFact,
  SessionQueueResumeResult,
} from "@otk/contract";
import { promptPost } from "./native-operation.ts";
import { MAX_UPLOAD_BYTES, uploadSize } from "./native-upload.ts";
import {
  type AheadKind,
  nativeAhead,
  type PromptBlocked,
  type PromptEvidence,
  type PromptInput,
  type PromptPart,
  type PromptReceipt,
  type WithdrawReceipt,
} from "./submission-facts.ts";
import {
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import { fromFileUrl, relative, resolve, toFileUrl } from "@std/path";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import type { AttachmentPolicy } from "./native-policies.ts";
import type { ActionOperation, OpenCodeClient, V2Client } from "./client.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { interrupt } from "./interrupt.ts";
import { Messages } from "./messages.ts";
import { resumeSessionQueue } from "./queue-resume.ts";
import { applySelection } from "./selection.ts";
import type { NativeSession } from "./metadata.ts";
type NativeInput = Parameters<OpenCodeClient["session"]["prompt"]>[0];
type Prepared = Pick<NativeInput, "text" | "files" | "agents">;

/** Scalar metadata only: staged previews are still resolved by the read owner. */
export function promptPreflightSnapshot(raw: NativeSession): SessionFact {
  return {
    id: ids.encode(raw.id) as SessionFact["id"],
    workspace: { kind: "directory", path: raw.location.directory },
    title: raw.title ?? "",
    created: raw.time?.created ?? 0,
    updated: raw.time?.updated ?? 0,
    ...(raw.revert
      ? {
        revert: { boundaryID: raw.revert.messageID, messageIDs: [], files: [] },
      }
      : {}),
  };
}

/** Timing observes work and failures; it never changes readiness or admission. */
export async function measureHandoffStage<T>(
  operation: ActionOperation | undefined,
  stage: Parameters<NonNullable<ActionOperation["handoffTiming"]>>[0],
  work: () => Promise<T>,
  now: () => number = () => performance.now(),
): Promise<T> {
  const start = now();
  try {
    return await work();
  } finally {
    operation?.handoffTiming?.(stage, Math.max(0, now() - start));
  }
}

/** Bound best-effort post-admission work to the client's finite request budget. */
export function postAdmissionBudget(
  client: Pick<V2Client, "requestms">,
): number {
  return client.requestms;
}

/** All input validation/preparation precedes every native selection effect. */
export async function preparePrompt(
  parts: readonly PromptPart[],
  directory: string,
  policy?: AttachmentPolicy,
  signal?: AbortSignal,
): Promise<Prepared> {
  try {
    const text = parts.flatMap((p) => p.kind === "text" ? [p.text] : []).join(
      "",
    );
    const files = parts.filter((p) => p.kind === "file");
    if (policy && files.length > policy.maxrefs) {
      throw new HarnessError(
        "attachment",
        "Too many attachments in this prompt",
      );
    }
    let bytes = 0;
    for (const part of files) {
      if (part.source === "upload") {
        const size = uploadSize(part.dataBase64);
        if (size > MAX_UPLOAD_BYTES) {
          throw new HarnessError(
            "attachment.upload-size",
            "Upload exceeds the per-file byte limit",
          );
        }
        bytes += size;
        if (policy && bytes > policy.maxbytes) {
          throw new HarnessError(
            "attachment",
            "Attachments exceed the upload byte limit",
          );
        }
      }
    }
    const mention = (part: PromptPart) => {
      const value = part.mention;
      if (
        value &&
        (!Number.isSafeInteger(value.start) ||
          !Number.isSafeInteger(value.end) || value.start < 0 ||
          value.end < value.start ||
          text.slice(value.start, value.end) !== value.text)
      ) {
        throw new HarnessError(
          "attachment",
          "A mention no longer matches the prompt text. Select it again before sending.",
        );
      }
      return value ? { mention: { ...value } } : {};
    };
    const output: NonNullable<Prepared["files"]>[number][] = new Array(
      files.length,
    );
    const map = async (
      part: typeof files[number],
    ): Promise<NonNullable<Prepared["files"]>[number]> => {
      signal?.throwIfAborted();
      if (part.source === "resource") {
        throw new HarnessError(
          "attachment",
          "This opencode service cannot attach MCP resources. Remove the resource before sending.",
        );
      }
      if (part.source === "history") {
        throw new HarnessError(
          "attachment",
          "Resolve the recalled attachment before sending",
        );
      }
      if (part.source === "upload") {
        if (
          !/^[\w.+-]+\/[\w.+-]+$/.test(part.mime) ||
          encodeBase64(decodeBase64(part.dataBase64)) !== part.dataBase64
        ) {
          throw new HarnessError(
            "attachment",
            "Invalid upload bytes or MIME type",
          );
        }
        return {
          uri: `data:${part.mime};base64,${part.dataBase64}`,
          name: part.name,
          source: { type: "inline" },
          ...mention(part),
        };
      }
      let reference = part.path;
      if (reference.startsWith("file:")) {
        const url = new URL(reference);
        if (url.hostname && url.hostname !== "localhost") {
          throw new HarnessError(
            "attachment",
            "Remote file addresses are not supported. Choose a local file.",
          );
        }
        url.hostname = "";
        reference = fromFileUrl(url);
      }
      const path = resolve(directory, reference), uri = toFileUrl(path);
      try {
        const info = await Deno.stat(path);
        if (info.isDirectory) {
          if (part.range) {
            throw new HarnessError(
              "attachment",
              "Line ranges require a text file",
            );
          }
          let size = 0;
          for await (const entry of Deno.readDir(path)) {
            signal?.throwIfAborted();
            size += new TextEncoder().encode(entry.name).length + 2;
            if (size > MAX_UPLOAD_BYTES) {
              throw new HarnessError(
                "attachment",
                "Directory attachment exceeds the per-file byte limit",
              );
            }
          }
        } else {
          if (!info.isFile || info.size > MAX_UPLOAD_BYTES) {
            throw new HarnessError(
              "attachment",
              "Attachment is not a file or exceeds the per-file byte limit",
            );
          }
          // Read every selected byte before switches. Native still owns file URI
          // materialization and checks again at dispatch, including concurrent edits.
          const content = await Deno.readFile(path);
          signal?.throwIfAborted();
          if (content.length > MAX_UPLOAD_BYTES) {
            throw new HarnessError(
              "attachment",
              "Attachment exceeds the per-file byte limit",
            );
          }
          if (part.range) {
            if (
              !Number.isSafeInteger(part.range.start) || part.range.start < 1 ||
              part.range.end !== undefined &&
                (!Number.isSafeInteger(part.range.end) ||
                  part.range.end < part.range.start)
            ) throw new HarnessError("attachment", "Invalid file line range");
            try {
              if (content.includes(0)) throw new Error("binary");
              new TextDecoder("utf-8", { fatal: true }).decode(content);
            } catch {
              throw new HarnessError(
                "attachment",
                "Line ranges require a text file",
              );
            }
            uri.searchParams.set("start", String(part.range.start));
            if (part.range.end !== undefined) {
              uri.searchParams.set("end", String(part.range.end));
            }
          }
        }
      } catch (cause) {
        if (cause instanceof HarnessError) throw cause;
        signal?.throwIfAborted();
        throw new HarnessError(
          "attachment",
          `Cannot read attachment ${
            JSON.stringify(part.path)
          }. Restore access or remove it before sending.`,
        );
      }
      return {
        uri: uri.href,
        name: relative(directory, path) +
          (part.range
            ? `#${part.range.start}${
              part.range.end === undefined ? "" : `-${part.range.end}`
            }`
            : ""),
        ...mention(part),
      };
    };
    let next = 0;
    const worker = async () => {
      while (next < files.length) {
        const index = next++;
        output[index] = await map(files[index]);
      }
    };
    const results = await Promise.allSettled(
      Array.from(
        { length: Math.min(files.length, policy?.concurrency ?? 1) },
        worker,
      ),
    );
    const failed = results.find((r) => r.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const agents = parts.flatMap((part) =>
      part.kind === "agent" ? [{ name: part.name, ...mention(part) }] : []
    );
    signal?.throwIfAborted();
    return {
      text,
      ...(output.length ? { files: output } : {}),
      ...(agents.length ? { agents } : {}),
    };
  } catch (cause) {
    signal?.throwIfAborted();
    if (cause instanceof OperationFailure) throw cause;
    // This owner has performed no native mutation, including when a URI/base64
    // parser rejects before the filesystem read. The unsent draft is retryable.
    throw new OperationFailure(
      "rejected",
      cause instanceof HarnessError ? cause.code : "attachment",
      cause,
      cause instanceof HarnessError ? cause.facts : {
        reason: "The prompt attachments could not be prepared.",
      },
    );
  }
}
/** Native 2.x: a durable inbox admits Queue and Steer at any time, and an
 * exact pending item can be cancelled until it is promoted. It reserves no
 * turn: native promotes steers, including notifications, before Queue. */
export const v2PromptDelivery: PromptDeliveryFact = {
  queue: "native",
  steer: true,
  recall: "native-pending",
  interruptScope: "session-and-attached-work",
  // opencode 2.x commands and bare skill activations take no message ID.
  commandIdentity: false,
  // opencode 2.x records a shell command as its own activity, not a prompt.
  shellPrompt: false,
};

/** The kind of native inbox entry, as the bubble names what runs ahead. */
export function inboxKind(type: string): AheadKind {
  return type === "synthetic"
    ? "notification"
    : type === "user"
    ? "prompt"
    : "control";
}

/** The pre-switch check found native work or an inbox item ahead. */
class SelectionBlocked {}

/** A switch native itself refused as busy, before any prompt was posted. */
export function selectionRefusedBusy(cause: unknown): boolean {
  return cause instanceof SelectionBlocked ||
    cause instanceof OperationFailure && cause.outcome === "rejected" &&
      cause.code === "session.busy";
}

/** Direct callers and core callers share one same-session selection/prompt sequence. */
export class V2Prompt {
  readonly delivery = v2PromptDelivery;
  async findSubmission(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<PromptReceipt | undefined> {
    const evidence = await this.checkSubmission(sessionID, messageID, signal);
    if (evidence.state === "present") return evidence.receipt;
  }
  async checkSubmission(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<PromptEvidence> {
    try {
      return await this.client().observeAfterEffects(
        ids.decode(sessionID),
        signal,
        (current) => this.#readSubmission(sessionID, messageID, current),
      );
    } catch {
      signal.throwIfAborted();
      return { state: "unavailable" };
    }
  }
  async #readSubmission(
    sessionID: string,
    messageID: string,
    signal: AbortSignal,
  ): Promise<PromptEvidence> {
    // An inbox item can become a history row, so read the inbox first.
    const inbox = await this.reader.inbox(sessionID, signal).catch(() => {
      signal.throwIfAborted();
      return { state: "unavailable" as const };
    });
    if (
      inbox.state === "available" &&
      inbox.items.some((row) => row.id === messageID && row.type === "user")
    ) {
      const ahead = nativeAhead(
        inbox.items.map((row) => ({
          id: row.id,
          kind: inboxKind(row.type),
          ...(row.delivery === "queue" || row.delivery === "steer"
            ? { delivery: row.delivery }
            : {}),
        })),
        messageID,
      );
      return {
        state: "present",
        receipt: {
          messageID,
          state: "queued",
          ...(ahead?.length ? { ahead } : {}),
        },
      };
    }
    const history = await this.reader.exact(sessionID, messageID, signal);
    if (history.state === "available") {
      const row = history.message;
      return row.type === "user" && row.id === messageID
        ? { state: "present", receipt: { messageID, state: "started" } }
        : { state: "unavailable" };
    }
    return { state: inbox.state === "available" ? "absent" : inbox.state };
  }
  #tails = new Map<string, Promise<void>>();
  constructor(
    readonly client: () => V2Client,
    readonly policy?: AttachmentPolicy,
    readonly interruptSession?: (
      id: string,
      operation?: ActionOperation,
    ) => Promise<void>,
    readonly submitted?: (
      sessionID: string,
      messageID: string,
      origin: RequestOrigin,
    ) => Promise<void>,
    readonly reader: Messages = new Messages(client),
    readonly diagnostic: (error: unknown) => void = () => {},
  ) {}
  async prompt(
    input: PromptInput & { messageID: string },
    operation?: ActionOperation,
  ): Promise<PromptReceipt | PromptBlocked> {
    const native = ids.decode(input.sessionID),
      client = this.client();
    const started = performance.now();
    const work = client.sequence(native, async () => {
      client.signal.throwIfAborted();
      operation?.signal.throwIfAborted();
      operation?.handoffTiming?.("preflightMs", performance.now() - started);
      const readScalar = () =>
        measureHandoffStage(operation, "preflightMs", () =>
          client.read(
            (api) => api.session.get({ sessionID: native }),
            operation?.signal,
            "control",
          ));
      // Only path attachments need a location before preparation. Text, inline
      // bytes and mentions prepare before the one fresh final scalar read.
      const location = input.parts.some((part) =>
          part.kind === "file" && part.source === "path"
        )
        ? await readScalar()
        : undefined;
      const prepared = await measureHandoffStage(operation, "preflightMs", () =>
        preparePrompt(
          input.parts,
          location?.location.directory ?? "",
          this.policy,
          operation?.signal,
        ));
      const origin = operation?.key?.origin;
      if (this.submitted && origin) {
        await measureHandoffStage(operation, "provenanceMs", () =>
          this.submitted!(input.sessionID, input.messageID, origin));
      }
      const session = await readScalar();
      let snapshot: NativeSession | undefined = session;
      const invalidateSnapshot = () => {
        snapshot = undefined;
      };
      const fenced = operation?.promptSnapshot
        ? {
          ...operation,
          async beforeEffect() {
            const current = snapshot ?? await readScalar();
            snapshot = undefined;
            await operation.promptSnapshot!(promptPreflightSnapshot(current));
            await operation.beforeEffect();
          },
        }
        : operation;
      // An interrupted V2 turn can retain its busy timestamp indefinitely.
      // Only the live roster can fence a selection change or choose delivery.
      const busy = async () => {
        invalidateSnapshot();
        return Object.hasOwn(
          await client.read(
            (api) =>
              api.session.active({ signal: operation?.signal }),
            operation?.signal,
            "control",
          ),
          native,
        );
      };
      // A drain is an immediate handoff when idle, not a second FIFO. A native
      // run racing it may accept a same-selection prompt in its own inbox.
      const effective = input.delivery === "idle" ? undefined : input.delivery;
      const id = input.messageID;
      try {
        await measureHandoffStage(operation, "selectionMs", () =>
          this.#select(input, session, fenced, busy, invalidateSnapshot));
      } catch (cause) {
        // A real selection change waits for a quiet session. Nothing was
        // posted: this is a proven no-admission outcome, returned so that no
        // wrapper can record it as a failure (addendum 4).
        if (!selectionRefusedBusy(cause)) {
          throw cause;
        }
        return {
          state: "blocked",
          messageID: id,
          blocker: "selection-needs-idle",
        } satisfies PromptBlocked;
      }
      const delivery = input.delivery === "idle" && await busy()
        ? "queue"
        : effective;
      const post = promptPost(fenced);
      let postStarted: number | undefined;
      const postOperation = post && {
        ...post,
        async beforeEffect() {
          await post.beforeEffect();
          postStarted = performance.now();
        },
      };
      let admitted: Awaited<ReturnType<OpenCodeClient["session"]["prompt"]>>;
      try {
        if (!postOperation) {
          postStarted = performance.now();
        }
        admitted = await client.effect(
          (api) =>
            api.session.prompt({
              sessionID: native,
              id,
              ...prepared,
              ...(delivery ? { delivery } : {}),
            }),
          postOperation,
        );
      } finally {
        if (postStarted !== undefined) {
          operation?.handoffTiming?.("postMs", performance.now() - postStarted);
        }
      }
      if (delivery === "steer" && admitted?.delivery === "steer") {
        await this.#backgroundBlockingWork(client, native, operation);
      }
      // The native prompt endpoint durably enqueues this identity. Delivery into
      // its conversation is a later event, not an RPC completion fact.
      return {
        messageID: admitted?.id ?? id,
        state: "queued" as const,
        ...(admitted?.delivery ? { delivery: admitted.delivery } : {}),
      };
    }, operation);
    const tail = work.then(() => {}, () => {});
    this.#tails.set(native, tail);
    try {
      return await work;
    } finally {
      if (this.#tails.get(native) === tail) this.#tails.delete(native);
    }
  }
  /** OpenCode promotes steers between model steps. The native endpoint
   * releases blocking tools without cancelling them and is a no-op otherwise. */
  async #backgroundBlockingWork(
    client: V2Client,
    sessionID: string,
    operation?: ActionOperation,
  ): Promise<void> {
    try {
      await client.boundedEffect(
        (api) => api.session.background({ sessionID }),
        postAdmissionBudget(client),
        operation,
      );
    } catch (cause) {
      // Admission already succeeded: do not fail or replay the steer.
      this.diagnostic(
        new Error("Could not background blocking work after steer admission", {
          cause,
        }),
      );
    }
  }
  /** Apply the prompt's planned selection. A Queue or idle handoff changes
   * it only into a quiet session with no inbox item ahead. */
  async #select(
    input: PromptInput,
    session: Parameters<typeof applySelection>[1],
    operation: ActionOperation | undefined,
    busy: () => Promise<boolean>,
    invalidateSnapshot: () => void,
  ): Promise<void> {
    const client = this.client();
    await applySelection(
      client,
      session,
      input,
      operation,
      async (raw, change) => {
        await operation?.checkpoint("prompt-selection", {
          kind: "prompt-selection",
          value: change === "agent"
            ? { sessionID: input.sessionID, agent: input.agent }
            : {
              sessionID: input.sessionID,
              model: {
                provider: raw.model!.providerID,
                model: raw.model!.id,
              },
              ...(raw.model!.variant === undefined
                ? {}
                : { variant: raw.model!.variant }),
              ...(input.agent === undefined ? {} : { agent: input.agent }),
            },
        });
      },
      input.delivery === "idle" || input.delivery === "queue"
        ? async () => {
          invalidateSnapshot();
          const inbox = await this.reader.inbox(
            input.sessionID,
            operation?.signal ?? client.signal,
            undefined,
            "send",
          );
          if (
            inbox.state !== "available" ||
            inbox.items.some((item) => item.type !== "synthetic") ||
            await busy()
          ) throw new SelectionBlocked();
        }
        : undefined,
      "send",
      invalidateSnapshot,
    );
  }
  abort(id: string, operation?: ActionOperation): Promise<void> {
    if (this.interruptSession) return this.interruptSession(id, operation);
    return interrupt(this.client(), id, operation);
  }
  resumeQueue(
    id: string,
    operation?: ActionOperation,
  ): Promise<SessionQueueResumeResult> {
    return resumeSessionQueue(
      { client: this.client, reader: this.reader },
      id,
      operation,
    );
  }
  withdraw(
    id: string,
    messageID: string,
    operation?: ActionOperation,
  ): Promise<WithdrawReceipt> {
    const native = ids.decode(id), client = this.client();
    return client.sequence(native, async () => {
      const signal = operation?.signal ?? client.signal;
      const queued = await this.reader.inbox(id, signal);
      if (queued.state !== "available") return { state: "unconfirmed" };
      const held = queued.items.some((item) => item.id === messageID);
      if (held) {
        await client.effect(
          (api) =>
            api.session.inbox.cancel({ sessionID: native, inboxID: messageID }),
          operation,
          INBOX_CANCEL_SETTLED_TAGS,
        );
        const remaining = await this.reader.inbox(id, signal);
        if (
          remaining.state !== "available" ||
          remaining.items.some((item) => item.id === messageID)
        ) {
          return { state: "unconfirmed" };
        }
      }
      const history = await this.reader.exact(id, messageID, signal);
      if (history.state === "absent") {
        return { state: held ? "withdrawn" : "absent" };
      }
      return {
        state:
          history.message.type === "user" && history.message.id === messageID
            ? "started"
            : "unconfirmed",
      };
    }, operation);
  }
  async stop(): Promise<void> {
    await Promise.allSettled([...this.#tails.values()]);
  }
}

export const INBOX_CANCEL_SETTLED_TAGS = [
  "InboxConflictError",
  "Session.InboxConflictError",
  "ConflictError",
] as const;
