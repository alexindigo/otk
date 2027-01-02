// SPDX-License-Identifier: LGPL-3.0-only
import {
  HarnessError,
  type HarnessToolCallResult,
  type HarnessToolDefinition,
  type HarnessToolHandle,
} from "@otk/harness";
import {
  ascendingID,
  canonicalRequest,
  type HarnessState,
  isSessionID,
  type PeerMessageDelivery,
  type PeerMessageKind,
  type PeerMessageSendResult,
  requestFingerprint,
  sessionIDQualifier,
} from "@otk/protocol";
import type { IndexStore } from "../index/store.ts";
import {
  localExecution,
  localWrite,
  metadataReceipt,
  readExecution,
} from "../requests/policies.ts";
import {
  assertToolSessionInScope,
  HarnessToolDemand,
  type ManagedToolScope,
  resolveSessionToolLocation,
  type ToolDemandClock,
} from "../tools/demand.ts";
import type { FrameSource } from "../ws/connections.ts";
import { object, sessionID, text } from "../ws/params.ts";
import type { RpcContext, RpcRegistry } from "../ws/registry.ts";
import type { PromptLedger } from "./prompt-ledger/ledger.ts";

const qualifier = new RegExp(`^${sessionIDQualifier}`);
export function stripSessionQualifier(id: string): string {
  return id.replace(qualifier, "");
}
export function resolvePeerTargetSessionID(
  rawID: string,
  index: IndexStore,
  options: { allowInactive?: boolean } = {},
): string {
  // A qualified receipt remains usable after metadata eviction or deletion.
  if (isSessionID(rawID)) {
    if (options.allowInactive) return rawID;
    const entry = index.getMetadata(rawID);
    if (entry && !entry.deleted && !entry.archived) return rawID;
  } else {
    const matches = index.snapshotEntries().filter((entry) =>
      stripSessionQualifier(entry.id) === rawID &&
      (options.allowInactive || !entry.deleted && !entry.archived)
    );
    if (matches.length === 1) return matches[0].id;
    if (matches.length > 1) {
      throw new HarnessError(
        "params",
        "Ambiguous peer target; use its qualified session ID.",
      );
    }
  }
  throw new HarnessError("session", "That peer session is not available.");
}
export function escapePeerEnvelopeText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(
    ">",
    "&gt;",
  );
}
export function escapePeerEnvelopeAttribute(value: string): string {
  return escapePeerEnvelopeText(value).replaceAll('"', "&quot;").replaceAll(
    "'",
    "&apos;",
  )
    .replaceAll("\n", "&#10;").replaceAll("\r", "&#13;").replaceAll(
      "\t",
      "&#9;",
    );
}
export function formatPeerOriginLabel(
  title: string,
  senderSessionID: string,
): string {
  return `From ${title || senderSessionID}`;
}
export function formatPeerMessageText(input: {
  senderSessionID: string;
  label: string;
  kind: PeerMessageKind;
  text: string;
}): string {
  return `<peer-message sender="${
    escapePeerEnvelopeAttribute(input.senderSessionID)
  }" label="${
    escapePeerEnvelopeAttribute(input.label)
  }" kind="${input.kind}">\n${
    escapePeerEnvelopeText(input.text)
  }\n</peer-message>`;
}
export function peerMessageIdempotencyFingerprint(input: {
  targetSessionID: string;
  senderSessionID: string;
  delivery: PeerMessageDelivery;
  kind: PeerMessageKind;
  text: string;
}): Promise<string> {
  return requestFingerprint(canonicalRequest(input));
}
export interface PeerSendInput {
  toSessionID: string;
  text: string;
  delivery: PeerMessageDelivery;
  kind: PeerMessageKind;
  idempotencyKey?: string;
}
export function validatePeerSendInput(
  raw: Record<string, unknown>,
): PeerSendInput {
  const toSessionID = text(raw, "toSessionID")!;
  const body = text(raw, "text")!;
  const delivery = raw.delivery ?? "queue", kind = raw.kind ?? "message";
  if (
    delivery !== "queue" && delivery !== "steer" ||
    kind !== "message" && kind !== "handoff"
  ) {
    throw new HarnessError("params", "Invalid peer message delivery or kind.");
  }
  const idempotencyKey = text(raw, "idempotencyKey", true);
  if (idempotencyKey !== undefined && !idempotencyKey.length) {
    throw new HarnessError("params", "Expected non-empty idempotencyKey.");
  }
  return {
    toSessionID,
    text: body,
    delivery,
    kind,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  };
}
export function validatePeerListInput(
  raw: Record<string, unknown>,
): { limit: number; query?: string } {
  const limit = raw.limit ?? 20;
  if (
    !Number.isSafeInteger(limit) || Number(limit) < 1 || Number(limit) > 100
  ) {
    throw new HarnessError("params", "Expected peer list limit from 1 to 100.");
  }
  const query = text(raw, "query", true);
  return { limit: Number(limit), ...(query !== undefined ? { query } : {}) };
}
export function peerSessionToolDefinitions(): HarnessToolDefinition[] {
  return [
    {
      name: "send_session_message",
      description:
        "Send an attributed message or handoff to another session without attaching a client or answering its pending requests. Returns a qualified targetSessionID and messageID for check_session_message.",
      inputSchema: {
        type: "object",
        properties: {
          toSessionID: { type: "string" },
          text: { type: "string" },
          delivery: {
            type: "string",
            enum: ["queue", "steer"],
            default: "queue",
          },
          kind: {
            type: "string",
            enum: ["message", "handoff"],
            default: "message",
          },
          idempotencyKey: { type: "string" },
        },
        required: ["toSessionID", "text"],
        additionalProperties: false,
      },
    },
    {
      name: "check_session_message",
      description:
        "Check custody of a message you sent, using the qualified targetSessionID and messageID from its receipt. Does not wait for the other agent's response.",
      readOnlyHint: true,
      inputSchema: {
        type: "object",
        properties: {
          targetSessionID: { type: "string" },
          messageID: { type: "string" },
        },
        required: ["targetSessionID", "messageID"],
        additionalProperties: false,
      },
    },
    {
      name: "list_peer_sessions",
      description:
        "List a bounded set of active peer session identities and titles. No conversation contents are returned.",
      readOnlyHint: true,
      inputSchema: {
        type: "object",
        properties: {
          limit: { type: "integer", minimum: 1, maximum: 100 },
          query: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  ];
}
export function peerToolResult(value: unknown): HarnessToolCallResult {
  return { content: [{ type: "text", text: JSON.stringify(value ?? null) }] };
}
export function peerToolError(error: unknown): HarnessToolCallResult {
  return {
    content: [{
      type: "text",
      text: error instanceof Error
        ? error.message
        : "Peer message tool failed.",
    }],
    isError: true,
  };
}
export function peerSentReceipt(raw: unknown): PeerMessageSendResult {
  const value = object(raw), state = object(value.state);
  if (
    ![
      "admitted",
      "waiting",
      "handed",
      "accepted",
      "started",
      "settled",
      "withdrawn",
      "unknown",
    ].includes(String(state.phase)) ||
    value.deduplicated !== undefined && value.deduplicated !== true
  ) throw new TypeError("Invalid peer message receipt");
  return {
    targetSessionID: sessionID(value, "targetSessionID")!,
    messageID: text(value, "messageID")!,
    state: structuredClone(state) as PeerMessageSendResult["state"],
    ...(value.deduplicated === true ? { deduplicated: true } : {}),
  };
}
interface ScopeState {
  abort: AbortController;
  handle?: HarnessToolHandle;
}
export interface PeerMessagingOptions {
  rpc: RpcRegistry;
  index: IndexStore;
  ledger: PromptLedger;
  tools?: { idleMs?: number; clock?: ToolDemandClock };
  diagnostic?(error: unknown): void;
}
/** The one send-only owner. It never acquires any pending-request capabilities. */
export class PeerMessagingFeature implements FrameSource {
  readonly tools: HarnessToolDemand<ScopeState>;
  readonly #stops: (() => void)[] = [];
  readonly #abort = new AbortController();
  constructor(readonly options: PeerMessagingOptions) {
    const { rpc, index } = options;
    this.tools = new HarnessToolDemand<ScopeState>({
      ...options.tools,
      location: (id) => resolveSessionToolLocation(index, rpc, id),
      create: () => ({ abort: new AbortController() }),
      reconcile: (scope, current) => this.#attach(scope, current),
      retire: (scope) => {
        scope.state.abort.abort();
        scope.state.handle?.close();
      },
      diagnostic: options.diagnostic,
    });
    this.#stops.push(
      rpc.observeSessionActivity(({ method, sessionID }) => {
        if (
          method === "session.prompt" || method === "session.outbox.enqueue"
        ) this.tools.activity(sessionID);
      }),
      index.observe((entry) =>
        rpc.context.directStore().afterCurrentWrite(() =>
          this.tools.observe(
            entry.id,
            !entry.deleted && !entry.archived &&
              (entry.status === "busy" || entry.status === "retry"),
          )
        )
      ),
    );
    this.#register(rpc);
  }
  #register(rpc: RpcRegistry): void {
    const options = this.options;
    const sent = metadataReceipt("peer-message-sent", peerSentReceipt);
    rpc.register("session.peer.send", {
      params: (raw) => ({
        ...validatePeerSendInput(raw),
        toSessionID: sessionID(raw, "toSessionID")!,
        senderSessionID: sessionID(raw, "senderSessionID")!,
      }),
      execution: localExecution(
        ({ toSessionID }) => ({ sessionID: toSessionID }),
        sent,
      ),
      handler: async (ctx, input) => {
        const prepared = await this.#prepare(
          input,
          input.senderSessionID,
          ctx,
          ctx.execution?.signal ?? this.#abort.signal,
        );
        return localWrite(
          ctx,
          (tx) => options.ledger.admitPeerPromptInTx(prepared, tx),
          sent,
        );
      },
    });
    rpc.register("session.peer.status", {
      params: (raw) => ({
        targetSessionID: sessionID(raw, "targetSessionID")!,
        messageID: text(raw, "messageID")!,
      }),
      execution: readExecution(({ targetSessionID }) => ({
        sessionID: targetSessionID,
      })),
      handler: (ctx, input) =>
        options.ledger.checkPeerMessage(
          input.targetSessionID,
          input.messageID,
          undefined,
          ctx.execution?.signal ?? this.#abort.signal,
          ctx.execution?.wait,
        ),
    });
  }
  async #prepare(
    input: PeerSendInput,
    senderSessionID: string,
    ctx: RpcContext,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const targetSessionID = resolvePeerTargetSessionID(
      input.toSessionID,
      this.options.index,
    );
    const sender = this.options.index.getMetadata(senderSessionID);
    if (!sender || sender.deleted || sender.archived) {
      throw new HarnessError(
        "session",
        "The sending session is not available.",
      );
    }
    const label = formatPeerOriginLabel(sender.title, senderSessionID);
    const fingerprint = await peerMessageIdempotencyFingerprint({
      targetSessionID,
      senderSessionID,
      delivery: input.delivery,
      kind: input.kind,
      text: input.text,
    });
    const selection = await this.options.ledger.preparePeerTarget(
      targetSessionID,
      ctx,
      signal,
    );
    signal.throwIfAborted();
    return {
      sessionID: targetSessionID,
      messageID: ascendingID("msg"),
      text: formatPeerMessageText({
        senderSessionID,
        label,
        kind: input.kind,
        text: input.text,
      }),
      delivery: input.delivery,
      fingerprint,
      selection,
      origin: {
        kind: "peer" as const,
        senderSessionID,
        label,
        messageKind: input.kind,
        ...(input.idempotencyKey !== undefined
          ? { idempotencyKey: input.idempotencyKey }
          : {}),
      },
    };
  }
  #attach(
    scope: ManagedToolScope<ScopeState>,
    current: () => boolean,
  ): Promise<void> {
    if (current() && !scope.state.handle) {
      scope.state.handle = scope.location.toolHost!.attach({
        directory: scope.location.directory,
        serverName: "otk_sessions",
        serverVersion: "1",
        instructions:
          "Use otk_sessions to message other sessions. Never attach a non-interactive client to another session to send a message.",
        tools: peerSessionToolDefinitions(),
        call: (name, args, context, signal) =>
          this.#call(scope, name, args, context.sessionID, signal),
      });
    }
    return Promise.resolve();
  }
  async #call(
    scope: ManagedToolScope<ScopeState>,
    name: string,
    args: Record<string, unknown>,
    sender: string | undefined,
    signal: AbortSignal,
  ): Promise<HarnessToolCallResult> {
    try {
      const active = AbortSignal.any([signal, scope.state.abort.signal]);
      active.throwIfAborted();
      if (!sender) {
        throw new HarnessError("session", "A sending session is required.");
      }
      assertToolSessionInScope(
        (id) =>
          resolveSessionToolLocation(this.options.index, this.options.rpc, id),
        scope.location,
        sender,
      );
      const { ledger, rpc, index } = this.options;
      if (name === "send_session_message") {
        const input = await this.#prepare(
          validatePeerSendInput(args),
          sender,
          rpc.context,
          active,
        );
        active.throwIfAborted();
        return peerToolResult(
          rpc.context.directStore().write((tx) =>
            ledger.admitPeerPromptInTx(input, tx)
          ),
        );
      }
      if (name === "check_session_message") {
        const target = resolvePeerTargetSessionID(
          text(args, "targetSessionID")!,
          index,
          { allowInactive: true },
        );
        return peerToolResult(
          await ledger.checkPeerMessage(
            target,
            text(args, "messageID")!,
            sender,
            active,
          ),
        );
      }
      if (name === "list_peer_sessions") {
        const { limit, query } = validatePeerListInput(args);
        return peerToolResult(
          index.snapshotEntries().filter((entry) =>
            entry.id !== sender && !entry.deleted && !entry.archived &&
            (!query || entry.title.includes(query) || entry.id.includes(query))
          ).slice(0, limit).map((entry) => ({
            sessionID: entry.id,
            title: entry.title,
            directory: entry.directory,
            parentID: entry.parentID,
            status: entry.status,
          })),
        );
      }
      throw new HarnessError("params", "Unknown peer session tool.");
    } catch (error) {
      return peerToolError(error);
    }
  }
  async start(): Promise<void> {
    for (const entry of this.options.index.snapshotEntries()) {
      this.tools.observe(
        entry.id,
        !entry.deleted && !entry.archived &&
          (entry.status === "busy" || entry.status === "retry"),
      );
    }
    await this.tools.refresh();
  }
  subscriptions(id: string, count: number): void {
    this.tools.subscriptions(id, count);
  }
  instanceConnection(id: string, state: HarnessState): void {
    if (state === "connected" || state === "unavailable") {
      this.tools.connection(id, state);
    }
  }
  listen(): () => void {
    return () => {};
  }
  async close(): Promise<void> {
    this.#abort.abort();
    for (const stop of this.#stops) stop();
    await this.tools.close();
  }
}
