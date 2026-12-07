// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CallbackHandle,
  type CallbacksCapability,
  OperationFailure,
  type ProviderAttemptHandle,
  type ProvidersCapability,
} from "@otk/protocol";
import { spawnPodman } from "./podman.ts";

// Attached Podman exec carries raw TCP on stdin/stdout; no TTY or shell parsing.
const connector = `import os, select, socket, sys
with socket.create_connection((sys.argv[1], int(sys.argv[2]))) as conn:
    reads = [0, conn]
    while True:
        ready, _, _ = select.select(reads, [], [])
        if 0 in ready:
            incoming = os.read(0, 65536)
            if incoming:
                conn.sendall(incoming)
            else:
                reads.remove(0)
                conn.shutdown(socket.SHUT_WR)
        if conn in ready:
            outgoing = conn.recv(65536)
            if not outgoing:
                break
            sys.stdout.buffer.write(outgoing)
            sys.stdout.buffer.flush()
`;

const owners = new Map<number, string>();
const reject = (reason: string) =>
  new OperationFailure("rejected", "providers.callback", undefined, { reason });

export class CallbackRelays implements CallbacksCapability {
  #active = new Map<CallbackHandle, () => void>();
  constructor(
    readonly instance: string,
    readonly network: "pasta" | "host" | (() => "pasta" | "host"),
    readonly running: () => boolean,
  ) {}

  open({ port }: { port: number }): CallbackHandle {
    if (!this.running()) {
      throw reject("The provider's container is not running.");
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw reject("Invalid sign-in callback port.");
    }
    if (
      (typeof this.network === "function" ? this.network() : this.network) ===
        "host"
    ) {
      return { port, relayed: false };
    }
    const owner = owners.get(port);
    if (owner) {
      throw reject(
        `Sign-in port ${port} is already in use by ${owner}. Finish or cancel that sign-in first.`,
      );
    }
    let listener: Deno.TcpListener;
    try {
      listener = Deno.listen({ hostname: "127.0.0.1", port });
    } catch (error) {
      if (error instanceof Deno.errors.AddrInUse) {
        throw reject(
          `Sign-in port ${port} is already in use. Close the other sign-in and try again.`,
        );
      }
      throw reject(`Could not open sign-in port ${port}.`);
    }
    owners.set(port, this.instance);
    const handle = { port, relayed: true };
    const connections = new Set<AbortController>();
    this.#active.set(handle, () => {
      listener.close();
      owners.delete(port);
      for (const connection of connections) connection.abort();
    });
    void (async () => {
      try {
        for await (const socket of listener) {
          if (!this.#active.has(handle)) {
            socket.close();
            continue;
          }
          const controller = new AbortController();
          connections.add(controller);
          void this.#pipe(socket, port, controller).finally(() =>
            connections.delete(controller)
          );
        }
      } catch {
        /* Listener closed. No payload or request tracing. */
      } finally {
        this.close(handle);
      }
    })();
    return handle;
  }

  async #pipe(socket: Deno.TcpConn, port: number, controller: AbortController) {
    let child: Deno.ChildProcess | undefined;
    const { signal } = controller;
    const close = () => {
      try {
        socket.close();
      } catch { /* already closed */ }
      try {
        child?.kill();
      } catch { /* connector already exited */ }
    };
    signal.addEventListener("abort", close, { once: true });
    try {
      child = spawnPodman([
        "exec",
        "-i",
        this.instance,
        "python3",
        "-c",
        connector,
        "127.0.0.1",
        String(port),
      ], {
        stdin: "piped",
        stderr: "null",
      });
      const input = socket.readable.pipeTo(child.stdin, { signal }).catch(
        () => {},
      );
      await child.stdout.pipeTo(socket.writable, { signal }).catch(() => {});
      controller.abort();
      await Promise.allSettled([input, child.status]);
    } catch {
      /* Browser/provider disconnect or connector spawn refused. */
    } finally {
      controller.abort();
    }
  }

  close(handle: CallbackHandle): void {
    const release = this.#active.get(handle);
    if (!release) return;
    this.#active.delete(handle);
    release();
  }
  stop(): void {
    for (const handle of this.#active.keys()) this.close(handle);
  }
}

export function callbackPort(url: string): number | undefined {
  let redirect: URL;
  try {
    const uri = new URL(url).searchParams.get("redirect_uri");
    if (!uri) return undefined; // Device-code and out-of-band methods need no relay.
    redirect = new URL(uri);
  } catch {
    throw reject("The provider sent an invalid callback URL.");
  }
  if (!["localhost", "127.0.0.1"].includes(redirect.hostname)) return undefined;
  if (redirect.protocol !== "http:" && redirect.protocol !== "https:") {
    return undefined;
  }
  return redirect.port
    ? Number(redirect.port)
    : redirect.protocol === "https:"
    ? 443
    : 80;
}

export function relayProviders(
  inner: ProvidersCapability,
  callbacks: CallbacksCapability,
): ProvidersCapability {
  const wrap = (
    attempt: ProviderAttemptHandle,
  ): ProviderAttemptHandle => {
    if (attempt.info.kind !== "oauth") return attempt;
    let handle: CallbackHandle;
    try {
      const port = callbackPort(attempt.info.url);
      if (port === undefined) return attempt;
      attempt.signal.throwIfAborted();
      handle = callbacks.open({ port });
    } catch (error) {
      void attempt.cancel().catch(() => {});
      throw error;
    }
    const close = () => {
      clearTimeout(timer);
      attempt.signal.removeEventListener("abort", close);
      callbacks.close(handle);
    };
    const timer = setTimeout(
      close,
      Math.max(0, Math.min(2_147_483_647, attempt.info.expires - Date.now())),
    );
    attempt.signal.addEventListener("abort", close, { once: true });
    return {
      ...attempt,
      async status(signal) {
        try {
          const status = await attempt.status(signal);
          if (status !== "pending") close();
          return status;
        } catch (error) {
          if (!signal?.aborted) close();
          throw error;
        }
      },
      async complete(code, operation) {
        try {
          await attempt.complete(code, operation);
        } finally {
          close();
        }
      },
      async cancel(operation) {
        close();
        await attempt.cancel(operation);
      },
    };
  };
  return {
    list: inner.list.bind(inner),
    signIn: inner.signIn?.bind(inner),
    observe: inner.observe.bind(inner),
    account: inner.account.bind(inner),
    readAgentModels: inner.readAgentModels?.bind(inner),
    async start(input, operation) {
      const attempt = await inner.start(input, operation);
      return attempt ? wrap(attempt) : null;
    },
  };
}
