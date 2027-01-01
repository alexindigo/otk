// SPDX-License-Identifier: LGPL-3.0-only
import { hasAdbControlCharacters, validateAdbDeviceConfig } from "./config.ts";
import { type AdbForwardRequest, parseAdbForwardRequest } from "./forward.ts";

export type AdbHostVerdict =
  | { readonly action: "deny"; readonly reason: string }
  | {
    readonly action: "allow-forward";
    readonly rewritten?: string;
    readonly filter?: "devices" | "track-devices" | "forward";
    readonly switchToPipe?: boolean;
    readonly transportId?: boolean;
    readonly serial?: string;
    readonly forward?: AdbForwardRequest;
  };

export function encodeAdbFrame(payload: string): Uint8Array {
  const bytes = new TextEncoder().encode(payload);
  if (bytes.length > 0xffff) throw new Error("ADB frame too large");
  const frame = new Uint8Array(bytes.length + 4);
  frame.set(
    new TextEncoder().encode(bytes.length.toString(16).padStart(4, "0")),
    0,
  );
  frame.set(bytes, 4);
  return frame;
}

export function filterAdbDevicesPayload(
  payload: string,
  allowedSerials: ReadonlySet<string>,
): string {
  return payload.split("\n").filter((line) =>
    allowedSerials.has(line.trim().split(/\s+/)[0])
  ).map((line) => line + "\n").join("");
}

export function filterAdbForwardPayload(
  payload: string,
  allowedSerials: ReadonlySet<string>,
): string {
  return filterAdbDevicesPayload(payload, allowedSerials);
}

/** Host protocol is an allowlist, never a blacklist of known dangerous requests. */
export function classifyAdbHostRequest(
  command: string,
  allowed: ReadonlySet<string>,
): AdbHostVerdict {
  const deny: AdbHostVerdict = {
    action: "deny",
    reason: "ADB request not granted",
  };
  if (hasAdbControlCharacters(command)) return deny;
  if (
    ["host:version", "host:features", "host:host-features"].includes(command)
  ) return { action: "allow-forward" };
  if (/^host:devices(?:-l)?$/.test(command)) {
    return { action: "allow-forward", filter: "devices" };
  }
  if (/^host:track-devices(?:-l)?$/.test(command)) {
    return { action: "allow-forward", filter: "track-devices" };
  }
  if (command === "host:list-forward") {
    return { action: "allow-forward", filter: "forward" };
  }
  const modern = command.startsWith("host:tport:");
  if (
    command === "host:transport-any" || command === "host:transport-usb" ||
    command === "host:tport:any" || command === "host:tport:usb"
  ) {
    if (allowed.size !== 1) {
      return {
        action: "deny",
        reason:
          "Select a serial with -s; exactly one granted device is required",
      };
    }
    const serial = [...allowed][0];
    return {
      action: "allow-forward",
      rewritten: modern
        ? `host:tport:serial:${serial}`
        : `host:transport:${serial}`,
      serial,
      switchToPipe: true,
      ...(modern ? { transportId: true } : {}),
    };
  }
  if (command.startsWith("host:transport:")) {
    const serial = command.slice("host:transport:".length);
    return allowed.has(serial)
      ? { action: "allow-forward", serial, switchToPipe: true }
      : deny;
  }
  if (command.startsWith("host:tport:serial:")) {
    const serial = command.slice("host:tport:serial:".length);
    return allowed.has(serial)
      ? {
        action: "allow-forward",
        serial,
        switchToPipe: true,
        transportId: true,
      }
      : deny;
  }
  // Match against granted serials rather than splitting on ':': network serials contain colons.
  let serial: string | undefined;
  let subcommand: string | undefined;
  for (const candidate of [...allowed].sort((a, b) => b.length - a.length)) {
    const prefix = `host-serial:${candidate}:`;
    if (command.startsWith(prefix)) {
      serial = candidate;
      subcommand = command.slice(prefix.length);
      break;
    }
  }
  if (
    /^host-(?:usb|any):/.test(command) || command.startsWith("host:any:") ||
    /^host:(?:get-state|get-serialno|get-devpath|wait-for-(?:any|usb|local)-(?:device|recovery|rescue|sideload|bootloader|disconnect))$/
      .test(command)
  ) {
    if (allowed.size !== 1) return deny;
    serial = [...allowed][0];
    subcommand = command.slice(
      command.indexOf(":", command.startsWith("host:any:") ? 5 : 0) + 1,
    );
  }
  if (!serial || !subcommand) return deny;
  const forward = parseAdbForwardRequest(subcommand);
  if (
    !forward &&
    !/^(?:get-state|get-serialno|get-devpath|features|wait-for-(?:any|usb|local)-(?:device|recovery|rescue|sideload|bootloader|disconnect)|list-forward)$/
      .test(subcommand)
  ) return deny;
  return {
    action: "allow-forward",
    serial,
    rewritten: `host-serial:${serial}:${subcommand}`,
    ...(subcommand === "list-forward" ? { filter: "forward" as const } : {}),
    ...(forward ? { forward } : {}),
  };
}

export interface AdbAllowedDevice {
  readonly serial: string;
  readonly adbHost?: string;
  readonly adbPort?: number;
}
export interface AdbBrokerProxyOptions {
  readonly socketPath: string;
  readonly resolveAllowedDevices: () => readonly AdbAllowedDevice[];
  readonly subscribeGrants?: (changed: () => void) => () => void;
  readonly connectUpstream?: (
    endpoint: { readonly hostname: string; readonly port: number },
  ) => Promise<Deno.Conn>;
  readonly validateDirectory?: () => Promise<void>;
  readonly maxConnections?: number;
  readonly listen?: (path: string) => Deno.UnixListener;
}
type Device = { serial: string; adbHost: string; adbPort: number };
interface OwnedForward {
  readonly device: Device;
  readonly listener: Deno.TcpListener;
  readonly port: number;
  remote: string;
  readonly sockets: Set<Deno.Conn>;
  readonly jobs: Set<Promise<void>>;
  accept?: Promise<void>;
}

function endpointKey(device: Device): string {
  return `${device.adbHost}:${device.adbPort}`;
}
function safeClose(conn: { close(): void }): void {
  try {
    conn.close();
  } catch { /* Already closed. */ }
}
export async function writeAdbBytes(
  conn: Pick<Deno.Conn, "write">,
  bytes: Uint8Array,
): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const count = await conn.write(bytes.subarray(offset));
    if (!count) throw new Error("ADB write closed");
    offset += count;
  }
}
export async function readAdbBytes(
  conn: Pick<Deno.Conn, "read">,
  size: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const count = await conn.read(bytes.subarray(offset));
    if (count === null) throw new Error("ADB connection closed");
    offset += count;
  }
  return bytes;
}
export async function readAdbFrame(
  conn: Pick<Deno.Conn, "read">,
): Promise<string> {
  const header = new TextDecoder().decode(await readAdbBytes(conn, 4));
  if (!/^[0-9a-fA-F]{4}$/.test(header)) throw new Error("Malformed ADB frame");
  return new TextDecoder("utf-8", { fatal: true }).decode(
    await readAdbBytes(conn, parseInt(header, 16)),
  );
}

async function adbOkay(conn: Deno.Conn): Promise<void> {
  const status = new TextDecoder().decode(await readAdbBytes(conn, 4));
  if (status === "FAIL") throw new Error(await readAdbFrame(conn));
  if (status !== "OKAY") throw new Error("Malformed ADB response");
}
async function failAdb(conn: Deno.Conn, reason: string): Promise<void> {
  await writeAdbBytes(conn, new TextEncoder().encode("FAIL"));
  await writeAdbBytes(conn, encodeAdbFrame(reason));
}
function responseKind(command: string): "empty" | "double" | "frame" {
  if (
    /:(?:forward:|killforward:)/.test(command) || /:wait-for-/.test(command)
  ) return "double";
  return "frame";
}

/** One private listener per container scope; all upstream resources belong to its lifetime. */
export class AdbBrokerProxy {
  readonly #connections = new Set<Deno.Conn>();
  readonly #jobs = new Set<Promise<void>>();
  readonly #clients = new Set<Deno.Conn>();
  readonly #ownedForwards = new Map<number, OwnedForward>();
  readonly #maxConnections: number;
  readonly #selected = new Map<Deno.Conn, Device>();
  readonly #trackRefresh = new Set<() => void>();
  #listener?: Deno.UnixListener;
  #identity?: Deno.FileInfo;
  #accept?: Promise<void>;
  #unsubscribe?: () => void;
  #closing?: Promise<void>;
  #closed = false;
  constructor(readonly options: AdbBrokerProxyOptions) {
    this.#maxConnections = options.maxConnections ?? 64;
    if (
      !Number.isSafeInteger(this.#maxConnections) || this.#maxConnections < 1
    ) throw new Error("Invalid ADB connection limit");
  }

  #devices(): Map<string, Device> {
    const devices = new Map<string, Device>();
    const ambiguous = new Set<string>();
    for (const raw of this.options.resolveAllowedDevices()) {
      const config = validateAdbDeviceConfig(
        raw as unknown as Record<string, unknown>,
      );
      const device = {
        serial: config.serial,
        adbHost: config.adbHost,
        adbPort: config.adbPort,
      };
      const previous = devices.get(device.serial);
      if (previous && endpointKey(previous) !== endpointKey(device)) {
        ambiguous.add(device.serial);
      }
      devices.set(device.serial, device);
    }
    for (const serial of ambiguous) devices.delete(serial);
    return devices;
  }
  #live(device: Device): boolean {
    if (this.#closed) return false;
    const current = this.#devices().get(device.serial);
    return !!current && endpointKey(current) === endpointKey(device);
  }
  #grantsChanged(): void {
    for (const entry of this.#ownedForwards.values()) {
      if (!this.#live(entry.device)) this.#retireForward(entry);
    }
    for (const [conn, device] of this.#selected) {
      if (!this.#live(device)) safeClose(conn);
    }
    for (const refresh of this.#trackRefresh) refresh();
  }
  async #upstream(device?: Device): Promise<Deno.Conn> {
    const endpoint = {
      hostname: device?.adbHost ?? "127.0.0.1",
      port: device?.adbPort ?? 5037,
    };
    const conn = await (this.options.connectUpstream?.(endpoint) ??
      Deno.connect(endpoint));
    if (this.#closed) {
      safeClose(conn);
      throw new Error("ADB proxy closed");
    }
    this.#connections.add(conn);
    return conn;
  }
  #release(conn: Deno.Conn): void {
    this.#selected.delete(conn);
    this.#connections.delete(conn);
    safeClose(conn);
  }
  async open(): Promise<this> {
    if (this.#closed || this.#listener) {
      throw new Error("ADB proxy already opened or closed");
    }
    await this.options.validateDirectory?.();
    try {
      const stat = await Deno.lstat(this.options.socketPath);
      if (!stat.isSocket) throw new Error("ADB socket path conflict");
      await Deno.remove(this.options.socketPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
    this.#listener = this.options.listen?.(this.options.socketPath) ??
      Deno.listen({
        transport: "unix",
        path: this.options.socketPath,
      });
    this.#identity = await Deno.lstat(this.options.socketPath);
    try {
      await Deno.chmod(this.options.socketPath, 0o600);
      this.#unsubscribe = this.options.subscribeGrants?.(() =>
        this.#grantsChanged()
      );
      this.#accept = this.#acceptClients();
      void this.#accept.catch((error) => {
        console.error("ADB proxy accept failed:", error);
        void this.close().catch((error) =>
          console.error("ADB proxy close failed:", error)
        );
      });
      return this;
    } catch (error) {
      await this.close();
      throw error;
    }
  }
  async #acceptClients(): Promise<void> {
    try {
      for await (const conn of this.#listener!) {
        if (this.#clients.size >= this.#maxConnections) {
          safeClose(conn);
          continue;
        }
        this.#clients.add(conn);
        this.#connections.add(conn);
        const job = this.#handle(conn).catch(() => {}).finally(() => {
          this.#release(conn);
          this.#clients.delete(conn);
          this.#jobs.delete(job);
        });
        this.#jobs.add(job);
      }
    } catch (error) {
      if (!this.#closed) throw error;
    }
  }
  async #query(command: string, device?: Device): Promise<string> {
    const upstream = await this.#upstream(device);
    try {
      await writeAdbBytes(upstream, encodeAdbFrame(command));
      await adbOkay(upstream);
      return await readAdbFrame(upstream);
    } finally {
      this.#release(upstream);
    }
  }
  #allowedAt(endpoint: Device): Set<string> {
    return new Set(
      [...this.#devices().values()].filter((d) =>
        endpointKey(d) === endpointKey(endpoint)
      ).map((d) => d.serial),
    );
  }
  async #inventory(
    command: string,
    filter: "devices" | "forward",
  ): Promise<string> {
    const endpoints = new Map(
      [...this.#devices().values()].map((d) => [endpointKey(d), d]),
    );
    const payloads = await Promise.all(
      [...endpoints.values()].map(async (device) => {
        try {
          const payload = await this.#query(command, device);
          return { device, payload };
        } catch {
          return { device, payload: "" };
        } // A disconnected endpoint contributes no devices.
      }),
    );
    // Filter after all endpoint I/O settles, not while a slower endpoint is
    // still pending: a revoke during that wait must not leak an old snapshot.
    return payloads.map(({ device, payload }) =>
      (filter === "devices"
        ? filterAdbDevicesPayload
        : filterAdbForwardPayload)(
          payload,
          this.#allowedAt(device),
        )
    ).join("");
  }
  async #track(client: Deno.Conn, command: string): Promise<void> {
    const trackers = new Map<
      string,
      { conn?: Deno.Conn; payload: string; device: Device }
    >();
    const tasks = new Set<Promise<void>>();
    let finished = false;
    let writes = Promise.resolve();
    let writing = false;
    let dirty = false;
    let lastPayload: string | undefined;
    let rejectDone!: (reason: unknown) => void;
    const done = new Promise<void>((_, reject) => {
      rejectDone = reject;
    });
    const emit = () => {
      dirty = true;
      if (writing) return;
      writing = true;
      writes = (async () => {
        try {
          while (dirty && !finished) {
            dirty = false;
            const payload = [...trackers.values()].map((t) =>
              filterAdbDevicesPayload(t.payload, this.#allowedAt(t.device))
            ).join("");
            if (payload !== lastPayload) {
              await writeAdbBytes(client, encodeAdbFrame(payload));
              lastPayload = payload;
            }
          }
        } finally {
          writing = false;
        }
      })();
      writes.catch(rejectDone);
    };
    const start = async (
      entry: { conn?: Deno.Conn; payload: string; device: Device },
    ) => {
      let conn: Deno.Conn | undefined;
      try {
        conn = await this.#upstream(entry.device);
        if (finished || trackers.get(endpointKey(entry.device)) !== entry) {
          return;
        }
        entry.conn = conn;
        await writeAdbBytes(conn, encodeAdbFrame(command));
        await adbOkay(conn);
        while (!finished) {
          entry.payload = await readAdbFrame(conn);
          if (trackers.get(endpointKey(entry.device)) !== entry) return;
          emit();
          await writes;
        }
      } catch {
        if (!finished && trackers.get(endpointKey(entry.device)) === entry) {
          trackers.delete(endpointKey(entry.device));
          rejectDone(new Error("ADB tracking server disconnected"));
        }
      } finally {
        if (conn) this.#release(conn);
      }
    };
    const refresh = () => {
      const endpoints = new Map(
        [...this.#devices().values()].map((d) => [endpointKey(d), d]),
      );
      for (const [key, tracker] of trackers) {
        if (!endpoints.has(key)) {
          if (tracker.conn) this.#release(tracker.conn);
          trackers.delete(key);
        }
      }
      for (const [key, device] of endpoints) {
        if (trackers.has(key)) continue;
        const entry = { device, payload: "" };
        trackers.set(key, entry);
        const task = start(entry).finally(() => tasks.delete(task));
        tasks.add(task);
      }
      emit();
    };
    this.#trackRefresh.add(refresh);
    const disconnected = client.read(new Uint8Array(1)).then(
      () => undefined,
      () => undefined,
    );
    try {
      await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
      refresh();
      await Promise.race([done, disconnected]);
    } finally {
      finished = true;
      this.#trackRefresh.delete(refresh);
      for (const tracker of trackers.values()) {
        if (tracker.conn) this.#release(tracker.conn);
      }
      this.#release(client);
      await Promise.allSettled([...tasks, writes, disconnected]);
    }
  }
  async #pipe(
    from: Deno.Conn,
    to: Deno.Conn,
    device: Device,
    halfCloseOnEof = false,
    live: () => boolean = () => this.#live(device),
  ): Promise<void> {
    const buffer = new Uint8Array(65536);
    while (true) {
      const n = await from.read(buffer);
      if (!live()) throw new Error("ADB grant revoked");
      if (n === null) {
        if (halfCloseOnEof) {
          try {
            await to.closeWrite();
          } catch { /* Peer already closed stdin. */ }
        }
        return;
      }
      await writeAdbBytes(to, buffer.subarray(0, n));
    }
  }
  async #handle(client: Deno.Conn): Promise<void> {
    const command = await readAdbFrame(client);
    const verdict = classifyAdbHostRequest(
      command,
      new Set(this.#devices().keys()),
    );
    if (verdict.action === "deny") {
      await failAdb(client, verdict.reason);
      return;
    }
    if (verdict.filter === "track-devices") {
      await this.#track(client, command);
      return;
    }
    if (verdict.filter === "forward") {
      await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
      await writeAdbBytes(
        client,
        encodeAdbFrame(this.#forwardInventory(verdict.serial)),
      );
      return;
    }
    if (
      !verdict.serial &&
      verdict.filter === "devices"
    ) {
      const payload = await this.#inventory(command, verdict.filter);
      await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
      await writeAdbBytes(client, encodeAdbFrame(payload));
      return;
    }
    const granted = this.#devices();
    const device = verdict.serial ? granted.get(verdict.serial) : undefined;
    if (verdict.serial && !device) {
      await failAdb(client, "ADB grant revoked");
      return;
    }
    let upstream: Deno.Conn | undefined;
    let canFail = true;
    try {
      if (verdict.forward && device) {
        canFail = false; // #forward owns its one complete response sequence.
        await this.#forward(client, device, verdict.forward);
        return;
      }
      upstream = await this.#upstream(device ?? granted.values().next().value);
      if (device) {
        this.#selected.set(client, device);
        this.#selected.set(upstream, device);
        if (!this.#live(device)) return;
      }
      const request = verdict.rewritten ?? command;
      await writeAdbBytes(upstream, encodeAdbFrame(request));
      await adbOkay(upstream);
      if (verdict.switchToPipe && device) {
        const transportId = verdict.transportId
          ? await readAdbBytes(upstream, 8)
          : undefined;
        if (!this.#live(device)) return;
        await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
        if (transportId) await writeAdbBytes(client, transportId);
        // A selected smart socket still accepts host commands. Gate the service
        // frame before switching to opaque device bytes, or host:kill bypasses policy.
        const service = await readAdbFrame(client);
        if (/^host:(?:forward:|killforward:)/.test(service)) {
          const selected = classifyAdbHostRequest(
            `host-serial:${device.serial}:${service.slice(5)}`,
            new Set(this.#devices().keys()),
          );
          if (
            selected.action === "allow-forward" && selected.forward &&
            this.#live(device)
          ) {
            this.#release(upstream);
            upstream = undefined;
            canFail = false;
            await this.#forward(client, device, selected.forward);
            return;
          }
        }
        if (/^(?:host|reverse:)/i.test(service) || !this.#live(device)) {
          await failAdb(client, "ADB device service not granted");
          return;
        }
        await writeAdbBytes(upstream, encodeAdbFrame(service));
        await adbOkay(upstream);
        canFail = false;
        await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
        const a = this.#pipe(client, upstream, device, true);
        const b = this.#pipe(upstream, client, device);
        try {
          // Input EOF ends only stdin. Wait for output EOF, but fail immediately
          // if either direction errors or loses its grant.
          await Promise.race([b, a.then(() => b)]);
        } finally {
          this.#release(client);
          this.#release(upstream);
          await Promise.allSettled([a, b]);
        }
      } else {
        // Forward responses are owned by #forward; waits own their disconnect lifetime.
        if (responseKind(request) === "double") {
          await this.#waitForDevice(client, upstream, device);
          return;
        } else {
          const payload = await readAdbFrame(upstream);
          if (device && !this.#live(device)) return;
          await writeAdbBytes(client, new TextEncoder().encode("OKAY"));
          await writeAdbBytes(client, encodeAdbFrame(payload));
        }
      }
    } catch {
      if (canFail) await failAdb(client, "ADB request failed").catch(() => {});
    } finally {
      if (upstream) this.#release(upstream);
    }
  }

  async #forward(
    client: Deno.Conn,
    device: Device,
    request: AdbForwardRequest,
  ): Promise<void> {
    let response: Uint8Array;
    try {
      response = await this.#prepareForward(device, request);
    } catch {
      await failAdb(client, "ADB request failed");
      return;
    }
    // Once success begins, a write failure must only close the stream, not append FAIL.
    await writeAdbBytes(client, response);
  }

  async #prepareForward(
    device: Device,
    request: AdbForwardRequest,
  ): Promise<Uint8Array> {
    if (!this.#live(device)) throw new Error("ADB grant revoked");
    const port = Number(request.local.slice(4));
    let entry = this.#ownedForwards.get(port);
    if (
      entry &&
      (entry.device.serial !== device.serial ||
        endpointKey(entry.device) !== endpointKey(device))
    ) {
      throw new Error("ADB forward not owned by this device");
    }
    if (request.operation === "remove") {
      if (!entry) throw new Error("ADB forward not owned by this proxy");
      this.#retireForward(entry);
      await Promise.allSettled([entry.accept, ...entry.jobs]);
      return new TextEncoder().encode("OKAYOKAY");
    }
    if (entry) {
      if (request.noRebind) throw new Error("ADB forward already exists");
      entry.remote = request.remote!;
    } else {
      const listener = Deno.listen({
        transport: "tcp",
        hostname: "127.0.0.1",
        port,
      });
      entry = {
        device,
        listener,
        port: listener.addr.port,
        remote: request.remote!,
        sockets: new Set(),
        jobs: new Set(),
      };
      this.#ownedForwards.set(entry.port, entry);
      const owned = entry;
      const accept = this.#acceptForward(owned).catch(() =>
        this.#retireForward(owned)
      ).finally(() => this.#jobs.delete(accept));
      entry.accept = accept;
      this.#jobs.add(accept);
    }
    const portFrame = encodeAdbFrame(String(entry.port));
    const response = new Uint8Array(8 + portFrame.length);
    response.set(new TextEncoder().encode("OKAYOKAY"));
    response.set(portFrame, 8);
    return response;
  }

  #forwardInventory(serial?: string): string {
    return [...this.#ownedForwards.values()].filter((entry) =>
      this.#forwardLive(entry) && (!serial || entry.device.serial === serial)
    ).map((entry) =>
      `${entry.device.serial} tcp:${entry.port} ${entry.remote}\n`
    ).join("");
  }
  #forwardLive(entry: OwnedForward): boolean {
    return this.#ownedForwards.get(entry.port) === entry &&
      this.#live(entry.device);
  }
  #retireForward(entry: OwnedForward): void {
    if (this.#ownedForwards.get(entry.port) === entry) {
      this.#ownedForwards.delete(entry.port);
    }
    safeClose(entry.listener);
    for (const socket of entry.sockets) safeClose(socket);
  }
  async #acceptForward(entry: OwnedForward): Promise<void> {
    for await (const client of entry.listener) {
      if (
        !this.#forwardLive(entry) || this.#clients.size >= this.#maxConnections
      ) {
        safeClose(client);
        continue;
      }
      this.#clients.add(client);
      entry.sockets.add(client);
      const remote = entry.remote;
      const job = this.#relayForward(entry, client, remote).catch(() => {})
        .finally(() => {
          entry.sockets.delete(client);
          this.#clients.delete(client);
          safeClose(client);
          entry.jobs.delete(job);
          this.#jobs.delete(job);
        });
      entry.jobs.add(job);
      this.#jobs.add(job);
    }
  }
  async #relayForward(
    entry: OwnedForward,
    client: Deno.Conn,
    remote: string,
  ): Promise<void> {
    let upstream: Deno.Conn | undefined;
    const live = () => this.#forwardLive(entry);
    try {
      if (!live()) return;
      upstream = await this.#upstream(entry.device);
      entry.sockets.add(upstream);
      if (!live()) return;
      await writeAdbBytes(
        upstream,
        encodeAdbFrame(`host:transport:${entry.device.serial}`),
      );
      if (!live()) return;
      await adbOkay(upstream);
      if (!live()) return;
      await writeAdbBytes(upstream, encodeAdbFrame(remote));
      if (!live()) return;
      await adbOkay(upstream);
      if (!live()) return;
      const input = this.#pipe(client, upstream, entry.device, true, live);
      const output = this.#pipe(upstream, client, entry.device, false, live);
      try {
        await Promise.race([output, input.then(() => output)]);
      } finally {
        safeClose(client);
        this.#release(upstream);
        await Promise.allSettled([input, output]);
      }
    } finally {
      if (upstream) {
        entry.sockets.delete(upstream);
        this.#release(upstream);
      }
    }
  }

  async #waitForDevice(
    client: Deno.Conn,
    upstream: Deno.Conn,
    device?: Device,
  ): Promise<void> {
    const status = adbOkay(upstream);
    const disconnected = client.read(new Uint8Array(1)).then(
      () => false,
      () => false,
    );
    try {
      const ready = await Promise.race([status.then(() => true), disconnected]);
      if (!ready || (device && !this.#live(device))) return;
      await writeAdbBytes(client, new TextEncoder().encode("OKAYOKAY"));
    } finally {
      this.#release(client);
      this.#release(upstream);
      await Promise.allSettled([status, disconnected]);
    }
  }
  close(): Promise<void> {
    return this.#closing ??= this.#close();
  }
  async #close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribe?.();
    if (this.#listener) safeClose(this.#listener);
    for (const entry of this.#ownedForwards.values()) {
      this.#retireForward(entry);
    }
    for (const conn of this.#connections) safeClose(conn);
    await Promise.allSettled([this.#accept, ...this.#jobs]);
    await this.options.validateDirectory?.();
    try {
      const stat = await Deno.lstat(this.options.socketPath);
      if (
        stat.isSocket && stat.dev === this.#identity?.dev &&
        stat.ino === this.#identity?.ino
      ) await Deno.remove(this.options.socketPath);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
}

export async function createAdbBrokerProxy(
  options: AdbBrokerProxyOptions,
): Promise<AdbBrokerProxy> {
  return await new AdbBrokerProxy(options).open();
}
