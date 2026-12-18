// SPDX-License-Identifier: LGPL-3.0-only
import { signingKeyType, verifySshSignature } from "./keys.ts";
import {
  checkSignFlags,
  parseSshsigPreimage,
  parseSshUserauthPreimage,
} from "./sshsig.ts";
import { concat, SshReader, sshString, uint32 } from "./wire.ts";
import { join } from "@std/path";
import { captureOwnedSocket, signingSocketName } from "./install.ts";

type RestrictedRequest =
  | { kind: "identities"; response: Uint8Array }
  | { kind: "sign"; data: Uint8Array; flags: number }
  | { kind: "refuse" };

export type RestrictedAgentPurpose = "sshsig" | "ssh-userauth";

/** The only permitted agent operations; no message is forwarded verbatim. */
export function restrictedSigningRequest(
  body: Uint8Array,
  key: Uint8Array,
  purpose: RestrictedAgentPurpose = "sshsig",
): RestrictedRequest {
  if (body[0] === 11 && body.length === 1) {
    return {
      kind: "identities",
      response: concat(
        Uint8Array.of(12),
        uint32(1),
        sshString(key),
        uint32(0),
      ),
    };
  }
  if (body[0] === 13) {
    try {
      const reader = new SshReader(body.subarray(1));
      const candidate = reader.string();
      const data = reader.string();
      const flags = reader.uint32();
      reader.finish();
      if (
        key.length === candidate.length &&
        key.every((value, i) => value === candidate[i]) &&
        checkSignFlags(signingKeyType(key), flags)
      ) {
        if (purpose === "ssh-userauth") parseSshUserauthPreimage(data, key);
        else parseSshsigPreimage(data);
        return { kind: "sign", data, flags };
      }
    } catch {
      // Invalid requests only receive standard agent failure.
    }
  }
  return { kind: "refuse" };
}

type Sign = (data: Uint8Array, flags: number) => Promise<Uint8Array>;
const failure = Uint8Array.of(5);

/** Share one sign allowance across every connection to an invocation. */
export function restrictedSigningExchange(
  key: Uint8Array,
  sign: Sign,
  signal: AbortSignal,
  purpose: RestrictedAgentPurpose = "sshsig",
) {
  let consumed = false;
  return async function exchange(body: Uint8Array) {
    if (consumed || signal.aborted) return { body: failure, finished: false };
    const request = restrictedSigningRequest(body, key, purpose);
    if (request.kind === "identities") {
      return { body: request.response, finished: false };
    }
    if (body[0] === 13) consumed = true;
    if (request.kind === "sign") {
      try {
        const signature = await sign(request.data, request.flags);
        signal.throwIfAborted();
        if (await verifySshSignature(key, request.data, signature)) {
          signal.throwIfAborted();
          return {
            body: concat(Uint8Array.of(14), sshString(signature)),
            finished: true,
          };
        }
      } catch {
        // Approval denial, withdrawal, disconnection or expiry all fail closed.
      }
    }
    return { body: failure, finished: consumed };
  };
}

async function readPacket(
  conn: Deno.UnixConn,
): Promise<Uint8Array | undefined> {
  async function read(length: number) {
    const bytes = new Uint8Array(length);
    for (let offset = 0; offset < bytes.length;) {
      const count = await conn.read(bytes.subarray(offset));
      if (!count) return;
      offset += count;
    }
    return bytes;
  }
  const header = await read(4);
  if (!header) return;
  const length = new SshReader(header).uint32();
  if (length < 1 || length > 256 * 1024) return;
  return await read(length);
}

async function writePacket(conn: Deno.UnixConn, body: Uint8Array) {
  const packet = sshString(body);
  for (let offset = 0; offset < packet.length;) {
    const count = await conn.write(packet.subarray(offset));
    if (!count) throw new Error("Restricted signing agent disconnected");
    offset += count;
  }
}

export interface RestrictedAgent {
  readonly name: string;
  readonly done: Promise<void>;
  close(): void;
}

/** An invocation owns its listener, its accepted connections and one sign allowance. */
export async function openRestrictedAgent(
  directory: string,
  key: Uint8Array,
  sign: Sign,
  lifetime: AbortSignal,
  timeout = 30_000,
  validate: () => Promise<void> = async function uncheckedFixtureDirectory() {},
  purpose: RestrictedAgentPurpose = "sshsig",
): Promise<RestrictedAgent> {
  lifetime.throwIfAborted();
  const name = signingSocketName("a");
  const socket = join(directory, name);
  await validate();
  lifetime.throwIfAborted();
  // Same pilot check-then-bind limitation as the broker socket.
  const listener = Deno.listen({ path: socket, transport: "unix" });
  let remove: () => Promise<void>;
  try {
    remove = await captureOwnedSocket(socket, validate);
  } catch (error) {
    listener.close();
    throw error;
  }
  const abort = new AbortController();
  const connections = new Map<Deno.UnixConn, Promise<void>>();
  const exchange = restrictedSigningExchange(key, sign, abort.signal, purpose);
  const timer = setTimeout(close, timeout);
  lifetime.addEventListener("abort", close, { once: true });

  function close() {
    if (abort.signal.aborted) return;
    abort.abort();
    clearTimeout(timer);
    lifetime.removeEventListener("abort", close);
    listener.close();
    for (const conn of connections.keys()) conn.close();
  }

  async function serve(conn: Deno.UnixConn) {
    try {
      while (!abort.signal.aborted) {
        const packet = await readPacket(conn);
        if (!packet) break;
        const response = await exchange(packet);
        try {
          await writePacket(conn, response.body);
        } finally {
          if (response.finished) close();
        }
      }
    } catch {
      // A disconnected client must not affect other accepted connections.
    } finally {
      if (!abort.signal.aborted) conn.close();
      connections.delete(conn);
    }
  }

  async function run() {
    try {
      for await (const conn of listener) connections.set(conn, serve(conn));
    } finally {
      close();
      await Promise.all(connections.values());
      await remove();
    }
  }

  if (lifetime.aborted) close();
  return { name, close, done: run() };
}
