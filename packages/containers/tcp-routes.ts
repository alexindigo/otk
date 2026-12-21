// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CallbackHandle,
  type CallbacksCapability,
  OperationFailure,
} from "@otk/protocol";
import type { DockerConfig } from "./config.ts";
import { type PodmanRunner, spawnPodman } from "./podman.ts";
import { type LaunchSnapshot, NeedsRecovery } from "./snapshot.ts";
import {
  type PodmanVerification,
  VerificationUnavailable,
  verifyPodmanRead,
} from "./verification.ts";

const loopback = ["127.0.0.1", "::1"] as const;
const [ipv4Loopback] = loopback;
const pastaPort = 4096;
type Network = DockerConfig["network"];
type LoopbackDestination = Parameters<CallbacksCapability["open"]>[0];

function instanceRoute(
  network: Network,
  target: LoopbackDestination,
  transport: "podman" | "relay",
) {
  const direct = network === "host";
  // For the configured IPv4 pasta route, Podman 5.4.2 fails to start the
  // container if asked to publish ::1; the API is an IPv4 listener anyway.
  // The attached relay enters the namespace and can reach both families.
  const hostBindings = direct
    ? []
    : transport === "podman"
    ? [ipv4Loopback]
    : loopback;
  return { target, direct, hostBindings };
}

/** Podman allocates, arbitrates and releases this persistent publication. */
export function planOpenCodeRoute(network: Network, choosePort = freePort) {
  const route = instanceRoute(
    network,
    { host: ipv4Loopback, port: pastaPort },
    "podman",
  );
  if (route.direct) {
    const port = choosePort();
    return {
      port,
      containerPort: undefined,
      args: serveArgs(route.target.host, port),
    };
  }
  const { port: containerPort } = route.target;
  return {
    port: 0,
    containerPort,
    args: serveArgs("0.0.0.0", containerPort),
  };
}

function serveArgs(host: string, port: number): readonly string[] {
  return ["serve", "--hostname", host, "--port", String(port)];
}

function freePort(): number {
  using listener = Deno.listen({ hostname: ipv4Loopback, port: 0 });
  return listener.addr.port;
}

function publication(snapshot: LaunchSnapshot) {
  if (snapshot.containerPort === undefined) return;
  const route = instanceRoute(snapshot.config.network, {
    host: ipv4Loopback,
    port: snapshot.containerPort,
  }, "podman");
  const [host] = route.hostBindings;
  return { host, containerPort: route.target.port };
}

export function openCodePublishArgs(
  snapshot: LaunchSnapshot,
): readonly string[] {
  const binding = publication(snapshot);
  return binding ? ["-p", `${binding.host}::${binding.containerPort}`] : [];
}

export async function readOpenCodePublication(
  run: PodmanRunner,
  snapshot: LaunchSnapshot,
  id: string,
  verification?: PodmanVerification,
): Promise<LaunchSnapshot> {
  const binding = publication(snapshot);
  if (!binding) return snapshot;
  const args = ["port", id, `${binding.containerPort}/tcp`];
  const mapping = verification
    ? await verifyPodmanRead(
      "port",
      () => run(args, { signal: verification.signal }),
      verification,
    )
    : await run(args);
  if (mapping.code !== 0) {
    throw new Error(`Podman port failed (${mapping.code})`);
  }
  const [host, mappedPort] = mapping.stdout.trim().split(":", 2);
  const port = Number(mappedPort);
  if (
    !host || !mappedPort ||
    `${host}:${port}` !== mapping.stdout.trim() || !validPort(port)
  ) {
    const message = "Podman port returned no valid publication";
    throw verification
      ? new VerificationUnavailable(message)
      : new Error(message);
  }
  if (host !== binding.host) {
    throw new NeedsRecovery(
      "Published address does not match the recorded launch",
    );
  }
  return { ...snapshot, port };
}

export function openCodeRouteURL(
  snapshot: LaunchSnapshot,
  side: "host" | "instance",
): string {
  return `http://${ipv4Loopback}:${
    side === "instance"
      ? snapshot.containerPort ?? snapshot.port
      : snapshot.port
  }`;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function isCallbackHost(host: string): boolean {
  return host === "localhost" || loopback.some((address) => address === host);
}

function rejectCallback(reason: string) {
  return new OperationFailure("rejected", "providers.callback", undefined, {
    reason,
  });
}

export function callbackDestination(
  url: string,
): LoopbackDestination | undefined {
  let redirect: URL;
  try {
    const uri = new URL(url).searchParams.get("redirect_uri");
    if (!uri) return; // Device-code and out-of-band methods need no relay.
    redirect = new URL(uri);
  } catch {
    throw rejectCallback("The provider sent an invalid callback URL.");
  }
  // URL brackets an IPv6 literal; socket.getaddrinfo expects just the address.
  const host = redirect.hostname.replace(/^\[([^\]]+)\]$/, "$1");
  if (!isCallbackHost(host)) return;
  if (redirect.protocol !== "http:" && redirect.protocol !== "https:") return;
  const port = redirect.port
    ? Number(redirect.port)
    : redirect.protocol === "https:"
    ? 443
    : 80;
  return { host, port };
}

// Attached Podman exec carries raw TCP over stdin/stdout, without a TTY or a
// shell. Resolve inside the target namespace, not in the sidecar's namespace.
export const tcpConnector = `
import os, queue, select, socket, sys, threading, time

def resolve_candidates(host, port):
    flags = 0 if host == 'localhost' else socket.AI_NUMERICHOST
    return socket.getaddrinfo(host, port, socket.AF_UNSPEC, socket.SOCK_STREAM,
                              socket.IPPROTO_TCP, flags)

def dial_candidates(addresses, deadline):
    error = OSError('No TCP addresses')
    for i, (family, kind, protocol, _, address) in enumerate(addresses):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError('TCP connect deadline expired')
        conn = None
        try:
            conn = socket.socket(family, kind, protocol)
            # An unresponsive address cannot consume the entire attempt.
            conn.settimeout(remaining / (len(addresses) - i))
            conn.connect(address)
            conn.settimeout(None)
            return conn
        except OSError as failure:
            if conn is not None:
                conn.close()
            error = failure
    raise error

def connect_target(host, port, timeout):
    deadline = time.monotonic() + timeout
    result = queue.Queue()
    def connect():
        try:
            result.put(dial_candidates(resolve_candidates(host, port), deadline))
        except OSError as error:
            result.put(error)
    # NSS can block. Keep its lookup within the same attempt budget as dials.
    threading.Thread(target=connect, daemon=True).start()
    value = result.get(timeout=max(0, deadline - time.monotonic()))
    if isinstance(value, OSError):
        raise value
    return value

def bridge(conn):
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

if __name__ == '__main__':
    with connect_target(sys.argv[1], int(sys.argv[2]), 5) as conn:
        bridge(conn)
`;

const relayOwners = new Map<number, string>();

function bindLoopback(
  hosts: readonly string[],
  port: number,
): Deno.TcpListener[] {
  const listeners: Deno.TcpListener[] = [];
  try {
    for (const hostname of hosts) {
      listeners.push(Deno.listen({ hostname, port }));
    }
    return listeners;
  } catch (error) {
    for (const listener of listeners) listener.close();
    throw error;
  }
}

async function relayConnection(
  socket: Deno.TcpConn,
  id: string,
  { host, port }: LoopbackDestination,
  controller: AbortController,
) {
  let child: Deno.ChildProcess | undefined;
  const { signal } = controller;
  function close() {
    try {
      socket.close();
    } catch { /* already closed */ }
    try {
      child?.kill();
    } catch { /* connector already exited */ }
  }
  signal.addEventListener("abort", close, { once: true });
  try {
    child = spawnPodman([
      "exec",
      "-i",
      id,
      "python3",
      "-c",
      tcpConnector,
      host,
      String(port),
    ], { stdin: "piped", stderr: "null" });
    const input = socket.readable.pipeTo(child.stdin, { signal }).catch(
      () => {},
    );
    await child.stdout.pipeTo(socket.writable, { signal }).catch(() => {});
    controller.abort();
    await Promise.allSettled([input, child.status]);
  } catch {
    /* Browser/provider disconnect or connector spawn refused. No payload tracing. */
  } finally {
    controller.abort();
  }
}

export class InstanceTcpRelays implements CallbacksCapability {
  #active = new Map<CallbackHandle, () => void>();
  constructor(
    readonly instance: string,
    readonly network: () => Network,
    readonly containerID: () => string | undefined,
  ) {}

  open(destination: LoopbackDestination): CallbackHandle {
    const id = this.containerID();
    if (!id) throw rejectCallback("The provider's container is not running.");
    const { port, host } = destination;
    if (!validPort(port)) {
      throw rejectCallback("Invalid sign-in callback port.");
    }
    if (!isCallbackHost(host)) {
      throw rejectCallback("Invalid sign-in callback host.");
    }
    const { direct, hostBindings, target } = instanceRoute(
      this.network(),
      destination,
      "relay",
    );
    if (direct) return { port, relayed: false };
    const owner = relayOwners.get(port);
    if (owner) {
      throw rejectCallback(
        `Sign-in port ${port} is already in use by ${owner}. Finish or cancel that sign-in first.`,
      );
    }
    let listeners: Deno.TcpListener[];
    try {
      listeners = bindLoopback(hostBindings, port);
    } catch (error) {
      if (error instanceof Deno.errors.AddrInUse) {
        throw rejectCallback(
          `Sign-in port ${port} is already in use. Close the other sign-in and try again.`,
        );
      }
      throw rejectCallback(`Could not open sign-in port ${port}.`);
    }
    relayOwners.set(port, this.instance);
    const handle = { port, relayed: true };
    const connections = new Set<AbortController>();
    this.#active.set(handle, function release() {
      for (const listener of listeners) listener.close();
      relayOwners.delete(port);
      for (const connection of connections) connection.abort();
    });
    for (const listener of listeners) {
      void this.#accept(listener, handle, id, target, connections);
    }
    return handle;
  }

  async #accept(
    listener: Deno.TcpListener,
    handle: CallbackHandle,
    id: string,
    target: LoopbackDestination,
    connections: Set<AbortController>,
  ) {
    try {
      for await (const socket of listener) {
        if (!this.#active.has(handle)) {
          socket.close();
          continue;
        }
        const controller = new AbortController();
        connections.add(controller);
        void relayConnection(socket, id, target, controller).finally(() =>
          connections.delete(controller)
        );
      }
    } catch {
      /* Listener closed. No payload or request tracing. */
    } finally {
      this.close(handle);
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
