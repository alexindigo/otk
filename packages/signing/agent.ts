// SPDX-License-Identifier: LGPL-3.0-only
import { concat, SshReader, sshString, uint32 } from "./wire.ts";

const FAILURE = 5;
const REQUEST_IDENTITIES = 11;
const IDENTITIES_ANSWER = 12;
const SIGN_REQUEST = 13;
const SIGN_RESPONSE = 14;
// OpenSSH's maximum agent message length.
const MAX_AGENT_MESSAGE = 256 * 1024;

export class AgentError extends Error {
  override name = "AgentError";
}

export interface AgentIdentity {
  keyBlob: Uint8Array;
  comment: string;
}

async function readExactly(
  conn: Deno.UnixConn,
  length: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  for (let offset = 0; offset < length;) {
    const count = await conn.read(bytes.subarray(offset));
    if (!count) throw new AgentError("Truncated SSH agent response");
    offset += count;
  }
  return bytes;
}

async function writeAll(conn: Deno.UnixConn, bytes: Uint8Array): Promise<void> {
  for (let offset = 0; offset < bytes.length;) {
    const count = await conn.write(bytes.subarray(offset));
    if (!count) throw new AgentError("SSH agent write failed");
    offset += count;
  }
}

function readIdentities(reader: SshReader): AgentIdentity[] {
  const count = reader.uint32();
  if (count > Math.floor(reader.remaining / 8)) {
    throw new AgentError("Invalid SSH agent identity count");
  }
  const identities: AgentIdentity[] = [];
  const decoder = new TextDecoder();
  for (let i = 0; i < count; i++) {
    identities.push({
      keyBlob: reader.string(),
      comment: decoder.decode(reader.string()),
    });
  }
  return identities;
}

function readSignature(reader: SshReader): Uint8Array {
  const signature = reader.string();
  if (!signature.length) throw new AgentError("Empty SSH agent signature");
  return signature;
}

/** Only identity discovery and signing over an explicit local Unix socket. RFC 9987. */
export class AgentClient {
  constructor(readonly socketPath: string, readonly timeoutMs = 30_000) {}

  identities(): Promise<AgentIdentity[]> {
    return this.#request(
      Uint8Array.of(REQUEST_IDENTITIES),
      IDENTITIES_ANSWER,
      readIdentities,
    );
  }

  async sign(
    keyBlob: Uint8Array,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array> {
    if (1 + 12 + keyBlob.length + data.length > MAX_AGENT_MESSAGE) {
      throw new AgentError("Oversized SSH agent request");
    }
    return await this.#request(
      concat(
        Uint8Array.of(SIGN_REQUEST),
        sshString(keyBlob),
        sshString(data),
        uint32(flags),
      ),
      SIGN_RESPONSE,
      readSignature,
    );
  }

  async #request<T>(
    message: Uint8Array,
    expected: number,
    read: (r: SshReader) => T,
  ): Promise<T> {
    let conn: Deno.UnixConn | undefined;
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.timeoutMs;
    const timeout = new Promise<never>(function waitForTimeout(_, reject) {
      timer = setTimeout(function expire() {
        expired = true;
        reject(new AgentError("SSH agent request timed out"));
      }, timeoutMs);
    });
    const path = this.socketPath;
    async function exchange() {
      const socket = await Deno.connect({ transport: "unix", path });
      if (expired) {
        socket.close();
        throw new AgentError("SSH agent request timed out");
      }
      conn = socket;
      await writeAll(conn, sshString(message));
      const length = new SshReader(await readExactly(conn, 4)).uint32();
      if (length < 1 || length > MAX_AGENT_MESSAGE) {
        throw new AgentError("Invalid SSH agent packet length");
      }
      const reader = new SshReader(await readExactly(conn, length));
      const type = reader.take(1)[0];
      if (type === FAILURE && reader.remaining === 0) {
        throw new AgentError("SSH agent refused the request");
      }
      if (type !== expected) {
        throw new AgentError("Unexpected SSH agent response");
      }
      const result = read(reader);
      reader.finish();
      return result;
    }
    try {
      return await Promise.race([exchange(), timeout]);
    } catch (cause) {
      if (cause instanceof AgentError) throw cause;
      throw new AgentError("Could not complete SSH agent request", { cause });
    } finally {
      clearTimeout(timer);
      conn?.close();
    }
  }
}
