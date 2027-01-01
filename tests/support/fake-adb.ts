// SPDX-License-Identifier: LGPL-3.0-only
import {
  encodeAdbFrame,
  parseAdbForwardRequest,
  readAdbBytes,
  readAdbFrame,
  writeAdbBytes,
} from "@otk/target-adb";

const encoder = new TextEncoder();
export const fakeAdbTransportId = new Uint8Array([8, 7, 6, 5, 4, 3, 2, 1]);
export function closeFake(conn: { close(): void }): void {
  try {
    conn.close();
  } catch { /* Closed. */ }
}
export async function fakeText(conn: Deno.Conn, text: string): Promise<void> {
  await writeAdbBytes(conn, encoder.encode(text));
}
function syncHeader(kind: string, size: number): Uint8Array {
  const out = new Uint8Array(8);
  out.set(encoder.encode(kind));
  new DataView(out.buffer).setUint32(4, size, true);
  return out;
}
export class FakeAdbServer {
  readonly listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  readonly port = (this.listener.addr as Deno.NetAddr).port;
  readonly requests: string[] = [];
  readonly shells: string[] = [];
  readonly files = new Map<string, Uint8Array>();
  readonly fileModes = new Map<string, number>();
  readonly directories = new Set(["/data/local/tmp", "/sdcard"]);
  readonly syncRequests: string[] = [];
  readonly forwards = new Map([
    ["tcp:1", { serial: "A", remote: "tcp:2" }],
    ["tcp:3", { serial: "B", remote: "tcp:4" }],
  ]);
  forwardPortFrame: "port" | "none" | "partial" = "port";
  beforeForward?: (command: string) => void;
  blockWait = false;
  readonly waitEntered = Promise.withResolvers<void>();
  readonly waitReleased = Promise.withResolvers<void>();
  readonly trackers = new Set<Deno.Conn>();
  readonly #connections = new Set<Deno.Conn>();
  readonly #jobs = new Set<Promise<void>>();
  readonly #accept: Promise<void>;
  payload = "A\tdevice model:Pixel_10a\nB\tdevice model:Secret\n";
  #closed = false;
  constructor() {
    this.#accept = this.#run();
  }
  async #run(): Promise<void> {
    try {
      for await (const conn of this.listener) {
        this.#connections.add(conn);
        const job = this.#handle(conn).catch(() => {}).finally(() => {
          closeFake(conn);
          this.#connections.delete(conn);
          this.trackers.delete(conn);
          this.#jobs.delete(job);
        });
        this.#jobs.add(job);
      }
    } catch (error) {
      if (!this.#closed) throw error;
    }
  }
  async update(payload = this.payload): Promise<void> {
    this.payload = payload;
    await Promise.all(
      [...this.trackers].map((conn) =>
        writeAdbBytes(conn, encodeAdbFrame(payload)).catch(() => {})
      ),
    );
  }
  async #sync(conn: Deno.Conn): Promise<void> {
    while (true) {
      const header = await readAdbBytes(conn, 8);
      const kind = new TextDecoder().decode(header.subarray(0, 4));
      const size = new DataView(header.buffer).getUint32(4, true);
      const path = new TextDecoder().decode(await readAdbBytes(conn, size));
      this.syncRequests.push(`${kind}:${path}`);
      if (kind === "STAT") {
        const response = new Uint8Array(16);
        response.set(encoder.encode("STAT"));
        const key = path.replace(/\/+$/, "");
        new DataView(response.buffer).setUint32(
          4,
          this.directories.has(key)
            ? 0o040755
            : this.fileModes.get(key) ?? (this.files.has(key) ? 0o100644 : 0),
          true,
        );
        await writeAdbBytes(conn, response);
        continue;
      } else if (kind === "SEND") {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
          const next = await readAdbBytes(conn, 8);
          const id = new TextDecoder().decode(next.subarray(0, 4));
          const length = new DataView(next.buffer).getUint32(4, true);
          if (id === "DONE") break;
          if (id !== "DATA") throw new Error("bad sync");
          const bytes = await readAdbBytes(conn, length);
          chunks.push(bytes);
          total += bytes.length;
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.length;
        }
        const comma = path.lastIndexOf(",");
        this.files.set(path.slice(0, comma), bytes);
        this.fileModes.set(path.slice(0, comma), Number(path.slice(comma + 1)));
        await writeAdbBytes(conn, syncHeader("OKAY", 0));
        return;
      } else if (kind === "RECV") {
        const bytes = this.files.get(path);
        if (!bytes) {
          await writeAdbBytes(conn, syncHeader("FAIL", 7));
          await fakeText(conn, "missing");
          return;
        }
        await writeAdbBytes(conn, syncHeader("DATA", bytes.length));
        await writeAdbBytes(conn, bytes);
        await writeAdbBytes(conn, syncHeader("DONE", 0));
        return;
      } else throw new Error("bad sync operation");
    }
  }
  async #handle(conn: Deno.Conn): Promise<void> {
    const command = await readAdbFrame(conn);
    this.requests.push(command);
    await fakeText(conn, "OKAY");
    if (/^host:track-devices/.test(command)) {
      this.trackers.add(conn);
      await writeAdbBytes(conn, encodeAdbFrame(this.payload));
      await conn.read(new Uint8Array(1));
    } else if (/^host:devices/.test(command)) {
      await writeAdbBytes(conn, encodeAdbFrame(this.payload));
    } else if (
      command.startsWith("host:transport:") ||
      command.startsWith("host:tport:serial:")
    ) {
      if (command.startsWith("host:tport:")) {
        await writeAdbBytes(conn, fakeAdbTransportId);
      }
      const service = await readAdbFrame(conn);
      this.requests.push(service);
      await fakeText(conn, "OKAY");
      if (service === "sync:") await this.#sync(conn);
      else if (service.startsWith("shell,v2,raw:")) {
        const shell = service.slice("shell,v2,raw:".length);
        this.shells.push(shell);
        const out = encoder.encode(
          shell.startsWith("pm ") ? "Success\n" : "shell output\n",
        );
        const packet = new Uint8Array(5 + out.length + 6);
        packet[0] = 1;
        new DataView(packet.buffer).setUint32(1, out.length, true);
        packet.set(out, 5);
        packet[5 + out.length] = 3;
        new DataView(packet.buffer).setUint32(6 + out.length, 1, true);
        await writeAdbBytes(conn, packet);
        // A real shell stream consumes stdin packets independently of stdout.
        // Drain close-stdin before closing TCP, avoiding resets from unread data.
        while (true) {
          const input = await readAdbBytes(conn, 5);
          const count = new DataView(input.buffer).getUint32(1, true);
          await readAdbBytes(conn, count);
          if (input[0] === 4) break;
        }
      } else if (
        service === "exec:echo-delayed" ||
        service === "localabstract:echo-delayed"
      ) {
        await this.#outputAfterStdinEof(conn);
      } else if (service.startsWith("exec:")) {
        await fakeText(conn, "raw output\n");
      } else if (service.startsWith("reverse:")) {
        if (service.endsWith("list-forward")) {
          await writeAdbBytes(conn, encodeAdbFrame("tcp:1 tcp:2\n"));
        } else {
          await fakeText(conn, "OKAY");
          if (service.includes(":forward:")) {
            await writeAdbBytes(conn, encodeAdbFrame(""));
          }
        }
      } else {
        const buffer = new Uint8Array(65536);
        while (true) {
          const n = await conn.read(buffer);
          if (n === null) break;
          await writeAdbBytes(conn, buffer.subarray(0, n));
        }
      }
    } else if (command.includes(":list-forward")) {
      await writeAdbBytes(
        conn,
        encodeAdbFrame(
          [...this.forwards].map(([local, forward]) =>
            `${forward.serial} ${local} ${forward.remote}\n`
          ).join(""),
        ),
      );
    } else if (
      command.includes(":forward:") || command.includes(":killforward:") ||
      command.includes(":wait-for-")
    ) {
      if (command.includes(":wait-for-")) {
        if (this.blockWait) {
          this.waitEntered.resolve();
          try {
            await conn.read(new Uint8Array(1));
          } finally {
            this.waitReleased.resolve();
          }
        } else await fakeText(conn, "OKAY");
      } else await this.#forward(conn, command);
    } else if (
      command.endsWith(":features") || command === "host:host-features"
    ) {
      await writeAdbBytes(conn, encodeAdbFrame("shell_v2,cmd"));
    } else {
      await writeAdbBytes(
        conn,
        encodeAdbFrame(command.endsWith("get-state") ? "device" : "0029"),
      );
    }
  }
  async close(): Promise<void> {
    this.#closed = true;
    closeFake(this.listener);
    for (const conn of this.#connections) closeFake(conn);
    await Promise.allSettled([this.#accept, ...this.#jobs]);
  }

  async #outputAfterStdinEof(conn: Deno.Conn): Promise<void> {
    const buffer = new Uint8Array(1024);
    while (await conn.read(buffer) !== null) {
      /* Wait for peer's stdin EOF. */
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    await fakeText(conn, "after-stdin-eof");
  }

  async #forward(conn: Deno.Conn, command: string): Promise<void> {
    const match = /^host-serial:(.+):((?:forward|killforward):.+)$/.exec(
      command,
    );
    const request = match && parseAdbForwardRequest(match[2]);
    if (!match || !request) throw new Error("Invalid forward");
    this.beforeForward?.(command);
    const existing = this.forwards.get(request.local);
    if (request.operation === "remove") {
      // ADB's real listener table keys removal by local endpoint, not serial.
      this.forwards.delete(request.local);
      await fakeText(conn, "OKAY");
    } else {
      if (existing && request.noRebind) {
        await fakeText(conn, "FAIL");
        await writeAdbBytes(conn, encodeAdbFrame("listener exists"));
        return;
      }
      const local = request.local === "tcp:0" ? "tcp:1234" : request.local;
      this.forwards.set(local, { serial: match[1], remote: request.remote! });
      await fakeText(conn, "OKAY");
      if (this.forwardPortFrame === "port") {
        await writeAdbBytes(conn, encodeAdbFrame("1234"));
      } else if (this.forwardPortFrame === "partial") {
        await fakeText(conn, "00");
      }
    }
  }
}
