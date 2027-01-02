// SPDX-License-Identifier: LGPL-3.0-only
import type {
  SessionID,
  ToolHostAttachmentInput,
  ToolHostHandle,
} from "@otk/contract";
import { parseJson } from "@otk/json";
import type { Endpoint } from "@opencode/client/service";
import { serviceHeaders } from "./discovery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";

type Socket = Pick<WebSocket, "send" | "close" | "addEventListener"> & {
  readonly readyState: number;
};
/** Deno's non-standard header overload is absent when checking with lib.dom. */
function nativeSocket(url: URL, headers: Record<string, string>): WebSocket {
  const Constructor = WebSocket as unknown as {
    new (url: URL, options: { headers: HeadersInit }): WebSocket;
  };
  return new Constructor(url, { headers });
}
export interface ClientMcpOptions {
  webSocketFactory?(url: URL, headers: Record<string, string>): Socket;
  setTimeout?(fn: () => void, ms: number): number;
  clearTimeout?(id: number): void;
  diagnostic?(error: unknown): void;
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function sameToolEndpoint(
  a: Endpoint | undefined,
  b: Endpoint,
): boolean {
  if (!a || a.url !== b.url) return false;
  const headers = [a, b].map((endpoint) =>
    Object.entries(serviceHeaders(endpoint)).sort(([a], [b]) =>
      a.localeCompare(b)
    )
  );
  return JSON.stringify(headers[0]) === JSON.stringify(headers[1]);
}
/** The native client is the MCP client; OTK answers server requests on this socket. */
export class V2ClientMcpPeer implements ToolHostHandle {
  #endpoint?: Endpoint;
  #socket?: Socket;
  #connection?: AbortController;
  #calls = new Map<string | number, AbortController>();
  #initialized = false;
  #closed = false;
  #retry?: number;
  #attempt = 0;
  #advertised: Pick<ToolHostAttachmentInput, "instructions" | "tools">;
  constructor(
    readonly attachment: ToolHostAttachmentInput,
    endpoint?: Endpoint,
    readonly options: ClientMcpOptions = {},
  ) {
    this.#advertised = attachment;
    if (endpoint) this.reconnect(endpoint);
  }
  update(next: Pick<ToolHostAttachmentInput, "instructions" | "tools">): void {
    this.#advertised = next;
    if (this.#initialized) {
      this.#send({ method: "notifications/tools/list_changed" });
    }
  }
  #send(frame: Record<string, unknown>, socket = this.#socket): void {
    if (socket === this.#socket && socket?.readyState === 1) {
      socket.send(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    }
  }
  #clearRetry(): void {
    if (this.#retry !== undefined) {
      (this.options.clearTimeout ?? clearTimeout)(this.#retry);
    }
    this.#retry = undefined;
  }
  #disconnect(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#initialized = false;
    this.#connection?.abort();
    this.#connection = undefined;
    for (const call of this.#calls.values()) call.abort();
    this.#calls.clear();
    if (socket && socket.readyState < 2) socket.close();
  }
  reconnect(endpoint: Endpoint): void {
    if (this.#closed) return;
    if (
      this.#socket && this.#socket.readyState < 2 &&
      sameToolEndpoint(this.#endpoint, endpoint)
    ) return;
    this.#endpoint = endpoint;
    this.#clearRetry();
    this.#disconnect();
    this.#connect();
  }
  #schedule(): void {
    if (this.#closed || this.#retry !== undefined) return;
    const delay = Math.min(100 * 2 ** Math.min(this.#attempt++, 7), 10_000);
    this.#retry =
      (this.options.setTimeout ?? ((fn, ms) => Number(setTimeout(fn, ms))))(
        () => {
          this.#retry = undefined;
          this.#connect();
        },
        delay,
      );
  }
  #connect(): void {
    if (this.#closed || !this.#endpoint) return;
    try {
      const url = new URL("/api/experimental/client-mcp", this.#endpoint.url);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("name", this.attachment.serverName);
      url.searchParams.set("location[directory]", this.attachment.directory);
      const socket = this.#socket = (this.options.webSocketFactory ??
        nativeSocket)(url, serviceHeaders(this.#endpoint));
      const connection = this.#connection = new AbortController();
      socket.addEventListener("message", (event) => {
        if (this.#socket !== socket) return;
        void this.#receive(
          (event as MessageEvent).data,
          socket,
          connection.signal,
        );
      });
      socket.addEventListener("error", () => {
        // The close event owns retry and cancellation; no unhandled error event.
      });
      socket.addEventListener("close", (event) => {
        if (this.#socket !== socket) return;
        this.#disconnect();
        if ((event as CloseEvent).code !== 1000) this.#schedule();
      });
    } catch (error) {
      this.options.diagnostic?.(error);
      this.#schedule();
    }
  }
  async #receive(
    data: unknown,
    socket: Socket,
    signal: AbortSignal,
  ): Promise<void> {
    let id: string | number | undefined;
    try {
      const message: unknown = parseJson(
        typeof data === "string"
          ? data
          : new TextDecoder().decode(data as ArrayBuffer),
      );
      if (!object(message) || message.jsonrpc !== "2.0") return;
      id = typeof message.id === "string" || typeof message.id === "number"
        ? message.id
        : undefined;
      const params = object(message.params) ? message.params : {};
      if (message.method === "notifications/initialized") {
        this.#initialized = true;
        this.#attempt = 0;
        return;
      }
      if (message.method === "notifications/cancelled") {
        this.#calls.get(params.requestId as string | number)?.abort();
        return;
      }
      if (id === undefined) return;
      let result: unknown;
      switch (message.method) {
        case "initialize":
          result = {
            protocolVersion: params.protocolVersion ?? "2025-11-25",
            serverInfo: {
              name: this.attachment.serverName,
              version: this.attachment.serverVersion,
            },
            capabilities: { tools: { listChanged: true } },
            ...(this.#advertised.instructions
              ? { instructions: this.#advertised.instructions }
              : {}),
          };
          break;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = {
            tools: this.#advertised.tools.map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
              ...(tool.readOnlyHint
                ? { annotations: { readOnlyHint: true } }
                : {}),
            })),
          };
          break;
        case "tools/call": {
          if (
            typeof params.name !== "string" ||
            !this.#advertised.tools.some((tool) => tool.name === params.name) ||
            params.arguments !== undefined && !object(params.arguments)
          ) throw new TypeError("Invalid tool call");
          const meta = object(params._meta) ? params._meta : {};
          const native = meta["ai.opencode/sessionID"];
          const call = new AbortController();
          this.#calls.set(id, call);
          try {
            result = await this.attachment.call(
              params.name,
              (params.arguments ?? {}) as Record<string, unknown>,
              {
                ...(typeof native === "string"
                  ? { sessionID: ids.encode(native) as SessionID }
                  : {}),
                directory: this.attachment.directory,
              },
              AbortSignal.any([signal, call.signal]),
            );
          } finally {
            if (this.#calls.get(id) === call) this.#calls.delete(id);
          }
          break;
        }
        default:
          this.#send({
            id,
            error: { code: -32601, message: "Method not found" },
          }, socket);
          return;
      }
      if (!signal.aborted) this.#send({ id, result }, socket);
    } catch (error) {
      this.options.diagnostic?.(error);
      if (id !== undefined && !signal.aborted) {
        this.#send({
          id,
          error: { code: -32602, message: "Invalid MCP request" },
        }, socket);
      }
    }
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearRetry();
    this.#disconnect();
  }
}
