// SPDX-License-Identifier: LGPL-3.0-only
import { boundedInteger } from "./bounds.ts";

export interface ForwardTarget {
  readonly port: number;
  /** Loopback host of the target; the default is 127.0.0.1. */
  readonly host?: string;
}

/** A loopback TCP forward owned by its caller. */
export interface Forward {
  /** Base URL of the local listener that carries bytes to the target. */
  readonly address: string;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

function closeConn(connection: Deno.Conn): void {
  try {
    connection.close();
  } catch (error) {
    if (!(error instanceof Deno.errors.BadResource)) throw error;
  }
}

function bridgeTo(hostname: string, port: number): Forward {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const address = `http://127.0.0.1:${listener.addr.port}`;
  const closing = new AbortController();
  const connections = new Set<Deno.Conn>();
  const pending = new Set<Promise<void>>();

  async function bridge(incoming: Deno.Conn) {
    let outgoing: Deno.Conn | undefined;
    try {
      outgoing = await Deno.connect({ hostname, port });
      connections.add(outgoing);
      if (closing.signal.aborted) return;
      const options = { signal: closing.signal };
      await Promise.allSettled([
        incoming.readable.pipeTo(outgoing.writable, options),
        outgoing.readable.pipeTo(incoming.writable, options),
      ]);
    } finally {
      closeConn(incoming);
      connections.delete(incoming);
      if (outgoing) {
        closeConn(outgoing);
        connections.delete(outgoing);
      }
    }
  }

  async function accept() {
    try {
      for await (const connection of listener) {
        connections.add(connection);
        const work = bridge(connection).catch(() => {
          // A failed connection closes just that stream; the forward stays open.
        });
        pending.add(work);
        void work.then(() => pending.delete(work));
      }
    } catch (error) {
      if (!closing.signal.aborted) throw error;
    } finally {
      await Promise.all(pending);
    }
  }

  const closed = accept();
  return {
    address,
    closed,
    async close() {
      if (!closing.signal.aborted) {
        closing.abort();
        listener.close();
        for (const connection of connections) closeConn(connection);
      }
      await closed;
    },
  };
}

/** Opens a forward from a fresh 127.0.0.1 listener to a loopback target. */
export function forward(
  target: ForwardTarget,
  signal?: AbortSignal,
): Promise<Forward> {
  signal?.throwIfAborted();
  boundedInteger(target.port, "port", 1);
  if (target.port > 65535) throw new RangeError("Invalid port");
  const host = target.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new TypeError("Expected a loopback target");
  }
  return Promise.resolve(bridgeTo(host, target.port));
}
