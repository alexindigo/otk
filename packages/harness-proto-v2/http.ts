// SPDX-License-Identifier: LGPL-3.0-only
import { type AdapterContext, AdapterError } from "@otk/adapter";
import {
  type Forward,
  type LocalHost,
  type PipedProcess,
  settledOrAborted,
} from "@otk/harness-local";
import { parseJson, parseJsonRecord } from "@otk/json";

export type Row = Record<string, unknown>;
export const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
export const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
export const rows = (value: unknown): Row[] =>
  Array.isArray(value) ? value.map((item) => parseJsonRecord(item)) : [];

export function responseRows(response: Row): Row[] {
  if (!Array.isArray(response.data)) {
    throw fault("unavailable", "invalid-native-inventory");
  }
  return rows(response.data);
}

export function nextPage(response: Row, limit: number): string | undefined {
  return Array.isArray(response.data) && response.data.length >= limit
    ? text(parseJsonRecord(response.cursor).next)
    : undefined;
}

export function id(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new TypeError("Missing native identifier");
  }
  return value;
}

export function fault(
  category: AdapterError["category"],
  code: string,
  effect: AdapterError["effect"] = "none",
  retryAfterMs?: number,
): AdapterError {
  return new AdapterError({
    category,
    code,
    effect,
    retry: effect === "uncertain"
      ? "reconcile-first"
      : category === "rate-limit"
      ? "safe"
      : "never",
    retryAfterMs,
    message: code,
  });
}

export function processSettings(
  settings: AdapterContext["settings"],
  home: string,
) {
  const binary = text(settings.binary) ?? "opencode";
  const cwd = text(settings.cwd) ?? home;
  const env = Object.fromEntries(
    Object.entries(parseJsonRecord(settings.env)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  return { binary, cwd, env };
}

/** Reads line by line; a promise from `consume` holds back the next line. */
export async function lines(
  stream: ReadableStream<Uint8Array>,
  consume: (line: string) => Promise<void> | void,
  signal: AbortSignal,
): Promise<void> {
  const reader = stream.getReader();
  const cancel = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  const decoder = new TextDecoder();
  let partial = "";
  try {
    while (!signal.aborted) {
      const item = await reader.read();
      if (item.done) break;
      partial += decoder.decode(item.value, { stream: true });
      const complete = partial.split("\n");
      partial = complete.pop()!;
      for (const line of complete) {
        const busy = consume(line.replace(/\r$/, ""));
        if (busy) await settledOrAborted(busy, signal);
        if (signal.aborted) break;
      }
    }
    if (!signal.aborted && partial) await consume(partial + decoder.decode());
  } finally {
    signal.removeEventListener("abort", cancel);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export interface NativeEvent {
  readonly type: string;
  readonly data: Row;
  readonly created?: number;
}

/** Takes one event; a promise says when to read the next one. */
type Receive = (event: NativeEvent) => Promise<void> | void;

function retryAfter(value: string | null): number | undefined {
  if (!value) return;
  if (/^\d+$/.test(value)) return Number(value) * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
}

function httpError(response: Response, write: boolean): AdapterError {
  const { status } = response;
  const category = status === 404
    ? "not-found"
    : status === 401 || status === 403
    ? "auth"
    : status === 409
    ? "conflict"
    : status === 429
    ? "rate-limit"
    : status >= 500
    ? "unavailable"
    : "invalid";
  return fault(
    category,
    `native-http-${status}`,
    write && status >= 500 ? "uncertain" : "none",
    status === 429
      ? retryAfter(response.headers.get("retry-after"))
      : undefined,
  );
}

export function readError(error: unknown, signal: AbortSignal): AdapterError {
  if (error instanceof AdapterError) return error;
  return signal.aborted
    ? fault("aborted", "native-read-aborted")
    : fault("unavailable", "native-read-failed");
}

export class Connection {
  readonly runtimeID = crypto.randomUUID();
  readonly #life = new AbortController();
  #events?: AbortController;
  stream: Promise<void> = Promise.resolve();
  readonly signal: AbortSignal;
  version?: string;
  #closed?: Promise<void>;

  constructor(
    readonly child: PipedProcess,
    readonly route: Forward,
    parent: AbortSignal,
    readonly password: string,
    readonly receive: Receive,
  ) {
    this.signal = AbortSignal.any([this.#life.signal, parent]);
  }

  async #fetch(
    path: string,
    headers: Record<string, string>,
    init: RequestInit = {},
  ) {
    return await fetch(new URL(path, this.route.address), {
      ...init,
      redirect: "error",
      headers: {
        authorization: `Basic ${btoa(`opencode:${this.password}`)}`,
        ...headers,
      },
      signal: init.signal
        ? AbortSignal.any([this.signal, init.signal])
        : this.signal,
    });
  }

  json(
    path: string,
    signal: AbortSignal,
    body?: Row,
    onHttpRejection?: () => void,
  ): Promise<Row> {
    const method = body === undefined ? "GET" : "POST";
    return this.#exchange(method, path, signal, body, onHttpRejection);
  }

  async remove(path: string, signal: AbortSignal): Promise<void> {
    await this.#exchange("DELETE", path, signal);
  }

  async #exchange(
    method: "GET" | "POST" | "DELETE",
    path: string,
    signal: AbortSignal,
    body?: Row,
    onHttpRejection?: () => void,
  ): Promise<Row> {
    const write = method !== "GET";
    try {
      const response = await this.#fetch(
        path,
        body
          ? { accept: "application/json", "content-type": "application/json" }
          : { accept: "application/json" },
        { signal, method, body: body && JSON.stringify(body) },
      );
      if (!response.ok) {
        onHttpRejection?.();
        await response.body?.cancel().catch(() => {});
        throw httpError(response, write);
      }
      if (response.status === 204) return {};
      const decoded = parseJson<unknown>(await response.text());
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
        throw new TypeError("Native response is not a JSON object");
      }
      return decoded as Row;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      if (write) {
        throw fault("unavailable", "native-write-unconfirmed", "uncertain");
      }
      throw readError(error, AbortSignal.any([this.signal, signal]));
    }
  }

  async #listen(
    ready: PromiseWithResolvers<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const response = await this.#fetch("/api/event", {
      accept: "text/event-stream",
    }, { signal });
    if (
      !response.ok || !response.body ||
      !response.headers.get("content-type")?.startsWith("text/event-stream")
    ) {
      await response.body?.cancel();
      throw fault("unavailable", "native-event-stream");
    }
    let data: string[] = [];
    await lines(response.body, (line) => {
      if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      if (line || !data.length) return;
      const raw = data.join("\n");
      data = [];
      let event: Row;
      try {
        event = parseJsonRecord(parseJson(raw));
      } catch {
        return;
      }
      if (event.type === "server.connected") ready.resolve();
      else if (typeof event.type === "string") {
        return this.receive({
          type: event.type,
          data: parseJsonRecord(event.data),
          created: number(event.created),
        });
      }
    }, signal);
    if (!signal.aborted) {
      throw fault("unavailable", "native-event-stream-ended");
    }
  }

  async ready(signal: AbortSignal): Promise<void> {
    const info = await this.json("/api/info", signal);
    this.version = text(info.version);
    await this.connectEvents(signal);
  }

  async connectEvents(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.#events?.abort();
    const controller = this.#events = new AbortController();
    const ready = Promise.withResolvers<void>();
    const cancel = () => {
      ready.reject(signal.reason);
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    this.stream = this.#listen(
      ready,
      AbortSignal.any([this.signal, controller.signal]),
    );
    void this.stream.catch(ready.reject);
    try {
      await ready.promise;
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  close(): Promise<void> {
    return this.#closed ??= (async () => {
      this.#life.abort();
      await Promise.all([
        this.route.close(),
        this.child.close(),
        this.stream.catch(() => {}),
      ]);
    })();
  }
}

export async function launch(
  host: LocalHost,
  settings: AdapterContext["settings"],
  lifetime: AbortSignal,
  receive: Receive,
): Promise<Connection> {
  const { binary, cwd, env } = processSettings(settings, host.home);
  const password = crypto.randomUUID();
  const limit = AbortSignal.any([lifetime, AbortSignal.timeout(20000)]);
  const child = await host.process.pipe({
    command: binary,
    args: ["serve", "--hostname", "127.0.0.1", "--port", "0"],
    cwd,
    env: {
      ...env,
      OPENCODE_PASSWORD: password,
      OPENCODE_SERVER_PASSWORD: password,
    },
    stderr: "discard",
  }, limit);
  const ready = Promise.withResolvers<number>();
  void lines(child.stdout, (line) => {
    const match = /^server listening on http:\/\/127\.0\.0\.1:(\d+)$/.exec(
      line,
    );
    if (match) ready.resolve(Number(match[1]));
  }, lifetime).then(
    () => ready.reject(fault("unavailable", "native-exited-before-listen")),
    ready.reject,
  );

  function cancelled() {
    ready.reject(limit.reason);
  }
  limit.addEventListener("abort", cancelled, { once: true });
  let route: Forward | undefined;
  let connection: Connection | undefined;
  try {
    limit.throwIfAborted();
    const port = await ready.promise;
    route = await host.forward({ host: "127.0.0.1", port }, limit);
    connection = new Connection(child, route, lifetime, password, receive);
    await connection.ready(limit);
    return connection;
  } catch (error) {
    if (connection) await connection.close();
    else await Promise.all([child.close(), route?.close()]);
    throw error;
  } finally {
    limit.removeEventListener("abort", cancelled);
  }
}
