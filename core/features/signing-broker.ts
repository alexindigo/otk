// SPDX-License-Identifier: LGPL-3.0-only
import { basename, dirname, isAbsolute, join, relative } from "@std/path";
import { encodeBase64 } from "@std/encoding/base64";
import type { DesiredSigning, SigningKeyRef } from "@otk/protocol";
import {
  captureOwnedSocket,
  openRestrictedAgent,
  publicKeyFileFingerprint,
  type SigningDirectory,
  signingKeyType,
  signingSocketName,
} from "@otk/signing";
import type { SigningFeature } from "./signing.ts";

export interface SigningProfile {
  directory: SigningDirectory;
  mounts?: readonly string[];
}

export interface SigningBrokerLease {
  close(): Promise<void>;
}

export interface SigningCheckout {
  root: string;
  common: string;
}

function absoluteCheckoutPath(path: string): boolean {
  return isAbsolute(path) && path.length <= 4096 && !path.includes("\0");
}

function withinMount(mount: string, path: string): boolean {
  const rest = relative(mount, path);
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith("../");
}

/** First admit physical paths, then prove the relationship using independent Git evidence. */
export async function admitSigningCheckout(
  context: SigningCheckout,
  mounts: readonly string[] | undefined,
  ports: {
    realPath(path: string): Promise<string>;
    observedCommon(root: string): Promise<string | undefined>;
  },
): Promise<SigningCheckout> {
  if (![context.root, context.common].every(absoluteCheckoutPath)) {
    throw new Error("Invalid signing checkout path");
  }
  async function resolve(path: string) {
    try {
      return await ports.realPath(path);
    } catch {
      throw new Error("Unknown signing checkout");
    }
  }
  const [root, common] = await Promise.all([
    resolve(context.root),
    resolve(context.common),
  ]);
  if (mounts) {
    const allowed = await Promise.all(
      mounts.map(async function existing(mount) {
        return await ports.realPath(mount).catch(() => undefined);
      }),
    );
    for (
      const [logical, physical] of [[context.root, root], [
        context.common,
        common,
      ]]
    ) {
      const admitted = mounts.some((mount, i) =>
        withinMount(mount, logical) &&
        allowed[i] &&
        relative(mount, logical) === relative(allowed[i]!, physical)
      );
      if (!admitted) {
        throw new Error("Signing checkout is outside this instance's mounts");
      }
    }
  }
  if (await ports.observedCommon(root) !== common) {
    throw new Error(
      "Cannot verify the signing checkout's Git common directory",
    );
  }
  return { root, common };
}

async function observeGitCommon(root: string): Promise<string | undefined> {
  const git = await new Deno.Command("git", {
    args: [
      "-C",
      root,
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
    ],
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    stdin: "null",
    stderr: "null",
    stdout: "piped",
    signal: AbortSignal.timeout(5_000),
  }).output();
  if (!git.success) return;
  const [top, common, end, ...rest] = new TextDecoder().decode(git.stdout)
    .split("\n");
  if (top === root && common && end === "" && !rest.length) {
    return await Deno.realPath(common);
  }
}

/** A fresh linked worktree need not have its own project row yet. */
export function signingProject(
  checkout: SigningCheckout,
  lookup: (path: string) => string | undefined,
): string | undefined {
  const direct = lookup(checkout.root);
  const main = basename(checkout.common) === ".git"
    ? lookup(dirname(checkout.common))
    : undefined;
  if (direct && main && direct !== main) {
    throw new Error("Ambiguous signing checkout");
  }
  return direct ?? main;
}

interface BrokerPolicy {
  project(checkout: SigningCheckout): string | undefined;
  desired(project: string): DesiredSigning | undefined;
  pin(ref: SigningKeyRef): Uint8Array | undefined;
  sign(
    ref: SigningKeyRef,
    data: Uint8Array,
    flags: number,
  ): Promise<Uint8Array>;
}

function reply(...lines: string[]): Response {
  return new Response(
    lines.map((line) => line.replaceAll(/[\r\n\0]/g, " ")).join("\n") + "\n",
  );
}

export function chooseSigningKey(
  policy: DesiredSigning,
  requested: string,
): SigningKeyRef {
  const { key, source } = policy;
  const matches = requested === "default"
    ? [key]
    : (key.allowed ?? [key]).filter((candidate) =>
      candidate.fingerprint === requested
    );
  const [ref] = matches;
  if (matches.length === 1) {
    return { holderID: ref.holderID, fingerprint: ref.fingerprint };
  }
  const scope = source.kind === "default"
    ? "the server default"
    : `${source.kind} ${source.id}`;
  if (matches.length > 1) {
    throw new Error(
      `Signing key ${requested} has multiple holders in ${scope}`,
    );
  }
  throw new Error(`Signing key ${requested} is not allowed by ${scope}`);
}

const MAX_HOST_PUBLIC_KEY_BYTES = 16 * 1024;

export interface HostPublicKeyPorts {
  realPath(path: string): Promise<string>;
  stat(
    path: string,
  ): Promise<Pick<Deno.FileInfo, "isFile" | "size"> & { isSymlink?: boolean }>;
  readFile(path: string): Promise<Uint8Array>;
}

export interface SigningBrokerPorts {
  realPath(path: string): Promise<string>;
  observedCommon(root: string): Promise<string | undefined>;
  hostSshDir?: string;
  stat?: HostPublicKeyPorts["stat"];
  readFile?: HostPublicKeyPorts["readFile"];
}

function strictlyWithinDirectory(directory: string, path: string): boolean {
  const rest = relative(directory, path);
  return rest !== "" && !isAbsolute(rest) && rest !== ".." &&
    !rest.startsWith("../");
}

function defaultHostSshDir(): string | undefined {
  const home = Deno.env.get("HOME");
  return home && isAbsolute(home) ? join(home, ".ssh") : undefined;
}

/** Resolve a host-side ~/.ssh/*.pub reference to its SHA256 fingerprint. */
export async function resolveHostPublicKeyFingerprint(
  keyPath: string,
  hostSshDir: string | undefined,
  ports: HostPublicKeyPorts = {
    realPath: Deno.realPath,
    stat: Deno.lstat,
    readFile: Deno.readFile,
  },
): Promise<string> {
  if (
    !hostSshDir ||
    !absoluteCheckoutPath(hostSshDir) ||
    /[\r\n]/.test(hostSshDir)
  ) {
    throw new Error("Host SSH directory is unavailable");
  }
  if (
    !absoluteCheckoutPath(keyPath) ||
    /[\r\n]/.test(keyPath) ||
    !keyPath.endsWith(".pub") ||
    !strictlyWithinDirectory(hostSshDir, keyPath)
  ) {
    throw new Error(`Signing key path is not allowed: ${keyPath}`);
  }
  let resolvedSshDir: string;
  let resolvedFile: string;
  try {
    [resolvedSshDir, resolvedFile] = await Promise.all([
      ports.realPath(hostSshDir),
      ports.realPath(keyPath),
    ]);
  } catch {
    throw new Error(`Cannot resolve host signing key: ${keyPath}`);
  }
  if (
    !strictlyWithinDirectory(resolvedSshDir, resolvedFile) ||
    !resolvedFile.endsWith(".pub")
  ) {
    throw new Error(`Signing key path is not allowed: ${keyPath}`);
  }
  let info: Pick<Deno.FileInfo, "isFile" | "size"> & { isSymlink?: boolean };
  try {
    info = await ports.stat(resolvedFile);
  } catch {
    throw new Error(`Cannot resolve host signing key: ${keyPath}`);
  }
  if (
    !info.isFile || info.isSymlink || info.size > MAX_HOST_PUBLIC_KEY_BYTES
  ) {
    throw new Error(`Invalid host signing key file: ${keyPath}`);
  }
  let bytes: Uint8Array;
  try {
    bytes = await ports.readFile(resolvedFile);
  } catch {
    throw new Error(`Cannot resolve host signing key: ${keyPath}`);
  }
  if (bytes.byteLength > MAX_HOST_PUBLIC_KEY_BYTES) {
    throw new Error(`Invalid host signing key file: ${keyPath}`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Invalid host signing key file: ${keyPath}`);
  }
  try {
    return await publicKeyFileFingerprint(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid key";
    throw new Error(`Invalid host signing key ${keyPath}: ${detail}`);
  }
}

type RequestedSigningKey =
  | { kind: "fingerprint"; value: string }
  | { kind: "host-path"; path: string }
  | { kind: "outdated" }
  | { kind: "invalid" };

function parseRequestedKey(params: URLSearchParams): RequestedSigningKey {
  const fingerprints = params.getAll("fingerprint");
  const keyPaths = params.getAll("keyPath");
  if (fingerprints.length === 0 && keyPaths.length === 0) {
    return { kind: "outdated" };
  }
  if (fingerprints.length + keyPaths.length !== 1) {
    return { kind: "invalid" };
  }
  if (keyPaths.length === 1) {
    return { kind: "host-path", path: keyPaths[0] };
  }
  const requested = fingerprints[0];
  if (requested.startsWith("host-path:")) {
    return { kind: "host-path", path: requested.slice("host-path:".length) };
  }
  if (
    requested === "default" || /^SHA256:[A-Za-z0-9+/]{43}$/.test(requested)
  ) {
    return { kind: "fingerprint", value: requested };
  }
  return { kind: "invalid" };
}

export async function answerSigningRequest(
  request: Request,
  profile: SigningProfile,
  policy: BrokerPolicy,
  open: (
    key: Uint8Array,
    sign: (data: Uint8Array, flags: number) => Promise<Uint8Array>,
  ) => Promise<string>,
  ports: SigningBrokerPorts = {
    realPath: Deno.realPath,
    observedCommon: observeGitCommon,
  },
): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/ready") {
    return reply("otk-signing-v1");
  }
  if (
    request.method !== "GET" ||
    (url.pathname !== "/sign" && url.pathname !== "/key")
  ) {
    return reply("error", "Unknown signing broker operation");
  }
  const requested = parseRequestedKey(url.searchParams);
  if (requested.kind === "outdated") {
    return reply(
      "error",
      'Outdated Git signing wrapper. Use "Apply template changes" on the program row in Settings.',
    );
  }
  if (requested.kind === "invalid") {
    return reply("error", "Invalid Git signing fingerprint");
  }
  try {
    const checkout = await admitSigningCheckout(
      {
        root: url.searchParams.get("root") ?? "",
        common: url.searchParams.get("common") ?? "",
      },
      profile.mounts,
      ports,
    );
    const project = policy.project(checkout);
    if (!project) return reply("error", "Unknown signing checkout");
    const desired = policy.desired(project);
    if (!desired) {
      return reply("error", `no OTK signing key selected for ${checkout.root}`);
    }
    const effectiveFingerprint = requested.kind === "host-path"
      ? await resolveHostPublicKeyFingerprint(
        requested.path,
        ports.hostSshDir !== undefined ? ports.hostSshDir : defaultHostSshDir(),
        {
          realPath: ports.realPath,
          stat: ports.stat ?? Deno.lstat,
          readFile: ports.readFile ?? Deno.readFile,
        },
      )
      : requested.value;
    const ref = chooseSigningKey(desired, effectiveFingerprint);
    const key = policy.pin(ref);
    if (!key) {
      return reply(
        "error",
        "Selected OTK signing key is no longer volunteered",
      );
    }
    const text = `${signingKeyType(key)} ${encodeBase64(key)}`;
    if (url.pathname === "/key") return reply("key", text);
    const socket = await open(key, function sign(data, flags) {
      return policy.sign(ref, data, flags);
    });
    return reply("sign", socket, text);
  } catch (error) {
    return reply(
      "error",
      error instanceof Error ? error.message : "Signing broker failed",
    );
  }
}

async function openBroker(
  profile: SigningProfile,
  policy: BrokerPolicy,
): Promise<SigningBrokerLease> {
  const directory = profile.directory;
  const path = join(directory.path, signingSocketName("b"));
  const shutdown = new AbortController();
  const agents = new Set<Awaited<ReturnType<typeof openRestrictedAgent>>>();
  async function open(
    key: Uint8Array,
    sign: Parameters<typeof openRestrictedAgent>[2],
  ) {
    const agent = await openRestrictedAgent(
      directory.path,
      key,
      sign,
      shutdown.signal,
      30_000,
      directory.validate,
    );
    agents.add(agent);
    function forget() {
      agents.delete(agent);
    }
    agent.done.then(forget, forget);
    return agent.name;
  }
  try {
    await directory.validate();
    // Pilot check-then-bind: concurrent parent replacement can redirect creation to another user-writable location.
    const server = Deno.serve({
      transport: "unix",
      path,
      signal: shutdown.signal,
      onListen() {},
    }, function answer(request) {
      return answerSigningRequest(request, profile, policy, open);
    });
    const remove = await captureOwnedSocket(path, directory.validate);
    let closed: Promise<void> | undefined;
    const stop = async function stop() {
      shutdown.abort();
      await server.finished;
      await Promise.allSettled([...agents].map((agent) => agent.done));
      await remove();
    };
    return {
      close() {
        return closed ??= stop();
      },
    };
  } catch (error) {
    shutdown.abort();
    throw error;
  }
}

/** One service lifetime owns the host and all registered instance endpoints. */
export class SigningBroker {
  #leases = new Set<SigningBrokerLease>();
  #closed = false;
  constructor(readonly feature: SigningFeature) {}

  async open(profile: SigningProfile): Promise<SigningBrokerLease> {
    if (this.#closed) throw new Error("Signing broker is stopping");
    const { user, policy } = this.feature;
    const feature = this.feature;
    const lease = await openBroker(profile, {
      project(checkout) {
        return signingProject(
          checkout,
          (path) => policy.knownProject(user(), path),
        );
      },
      desired(project) {
        return policy.forScope(user(), { kind: "project", id: project });
      },
      pin(ref) {
        return feature.pin(ref);
      },
      sign(ref, data, flags) {
        return feature.sign(ref, data, flags);
      },
    });
    if (this.#closed) {
      await lease.close();
      throw new Error("Signing broker is stopping");
    }
    this.#leases.add(lease);
    return {
      close: async () => {
        this.#leases.delete(lease);
        await lease.close();
      },
    };
  }

  async close() {
    this.#closed = true;
    const leases = [...this.#leases];
    this.#leases.clear();
    await Promise.all(leases.map((lease) => lease.close()));
  }
}
