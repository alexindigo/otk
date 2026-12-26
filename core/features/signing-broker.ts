// SPDX-License-Identifier: LGPL-3.0-only
import { basename, dirname, isAbsolute, join, relative } from "@std/path";
import { encodeBase64 } from "@std/encoding/base64";
import {
  type DesiredSigning,
  type ExecutionScope,
  OTHER_CONTAINER_PROGRAM,
  type SigningKeyRef,
  type SigningScope,
  type SigningSshHost,
} from "@otk/protocol";
import {
  captureOwnedSocket,
  openRestrictedAgent,
  publicKeyFileFingerprint,
  type RestrictedAgentPurpose,
  type SigningDirectory,
  signingKeyType,
  signingSocketName,
} from "@otk/signing";
import type { SigningFeature } from "./signing.ts";
import { defaultSigningScope } from "./signing-policy.ts";

export interface SigningProfile {
  directory: SigningDirectory;
  mounts?: readonly string[];
  scope?: SigningScope;
}

/** New checkouts inherit instance signing scope before they have a project ID. */
export function containerSshAuthScope(scope: ExecutionScope): SigningScope {
  return scope.kind === "project"
    ? defaultSigningScope
    : { kind: "program", id: scope.id };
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

function normalizedAbsolutePath(path: string): boolean {
  if (!absoluteCheckoutPath(path)) return false;
  if (path.includes("//")) return false;
  if (path.length > 1 && path.endsWith("/")) return false;
  return !path.split("/").some((segment) =>
    segment === "." || segment === ".."
  );
}

function withinMount(mount: string, path: string): boolean {
  const rest = relative(mount, path);
  return !isAbsolute(rest) && rest !== ".." && !rest.startsWith("../");
}

async function admitSigningPaths(
  paths: readonly string[],
  mounts: readonly string[] | undefined,
  realPath: (path: string) => Promise<string>,
  subject: "checkout" | "directory",
  source: "caller" | "git" = "caller",
): Promise<string[]> {
  if (!paths.every(absoluteCheckoutPath)) {
    throw new Error(`Invalid signing ${subject} path`);
  }
  async function resolve(path: string) {
    try {
      return await realPath(path);
    } catch {
      throw new Error(`Unknown signing ${subject}`);
    }
  }
  const physicalPaths = await Promise.all(paths.map(resolve));
  if (mounts) {
    const allowed = await Promise.all(
      mounts.map(async function existing(mount) {
        return await realPath(mount).catch(() => undefined);
      }),
    );
    for (const [index, logical] of paths.entries()) {
      const admitted = mounts.some(function sameMount(mount, i) {
        const physicalMount = allowed[i];
        if (!physicalMount) return false;
        // Host Git can report the physical spelling of a symlinked mount.
        const reportedMount =
          source === "git" && withinMount(physicalMount, logical)
            ? physicalMount
            : mount;
        return withinMount(reportedMount, logical) &&
          relative(reportedMount, logical) ===
            relative(physicalMount, physicalPaths[index]);
      });
      if (!admitted) {
        throw new Error(`Signing ${subject} is outside this instance's mounts`);
      }
    }
  }
  return physicalPaths;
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
  const [root, common] = await admitSigningPaths(
    [context.root, context.common],
    mounts,
    (path) => ports.realPath(path),
    "checkout",
  );
  if (await ports.observedCommon(root) !== common) {
    throw new Error(
      "Cannot verify the signing checkout's Git common directory",
    );
  }
  return { root, common };
}

async function admitSigningDirectory(
  cwd: string,
  mounts: readonly string[] | undefined,
  ports: Pick<SigningBrokerPorts, "realPath">,
): Promise<string> {
  const [physical] = await admitSigningPaths(
    [cwd],
    mounts,
    (path) => ports.realPath(path),
    "directory",
  );
  return physical;
}

async function observeGitCheckout(
  cwd: string,
): Promise<SigningCheckout | undefined> {
  const git = await new Deno.Command("git", {
    args: [
      "-C",
      cwd,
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
      LC_ALL: "C",
    },
    stdin: "null",
    stderr: "piped",
    stdout: "piped",
    signal: AbortSignal.timeout(5_000),
  }).output();
  const text = new TextDecoder();
  if (!git.success) {
    if (text.decode(git.stderr).startsWith("fatal: not a git repository")) {
      return;
    }
    throw new Error("Cannot verify the signing directory's Git checkout");
  }
  const [root, common, end, ...rest] = text.decode(git.stdout)
    .split("\n");
  if (!root || !common || end !== "" || rest.length) {
    throw new Error("Cannot verify the signing directory's Git checkout");
  }
  return { root, common };
}

async function observeGitCommon(root: string): Promise<string | undefined> {
  try {
    const checkout = await observeGitCheckout(root);
    if (checkout?.root === root) return await Deno.realPath(checkout.common);
  } catch {
    return undefined;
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
  desiredScope?(scope: SigningScope): DesiredSigning | undefined;
  sshHost?(alias: string): SigningSshHost | undefined;
  localHolderID?: string;
  pin(ref: SigningKeyRef): Uint8Array | undefined;
  sign(
    ref: SigningKeyRef,
    data: Uint8Array,
    flags: number,
    purpose: RestrictedAgentPurpose,
  ): Promise<Uint8Array>;
}

function isSpecificProjectPolicy(desired: DesiredSigning): boolean {
  const { source } = desired;
  return source.kind === "project" ||
    (source.kind === "program" && source.id !== OTHER_CONTAINER_PROGRAM);
}

export function resolveBrokerSigningPolicy(
  project: string | undefined,
  scope: SigningScope | undefined,
  policy: Pick<BrokerPolicy, "desired" | "desiredScope">,
): DesiredSigning | undefined {
  const fromProject = project ? policy.desired(project) : undefined;
  if (fromProject && isSpecificProjectPolicy(fromProject)) return fromProject;
  const fromScope = scope ? policy.desiredScope?.(scope) : undefined;
  if (fromScope && fromScope.source.kind !== "default") return fromScope;
  return fromProject ?? fromScope;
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
  observedCheckout?(cwd: string): Promise<SigningCheckout | undefined>;
  sshConfig?(args: string[]): Promise<string>;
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

function validateSshDestination(destination: string): string {
  if (
    destination.length > 255 || /[\s\0]/.test(destination) ||
    !/^(?:(?!-)[A-Za-z0-9._-]+@)?(?!-)[A-Za-z0-9._-]+$/.test(destination)
  ) {
    throw new Error("Invalid SSH destination");
  }
  return destination;
}

function splitSshDestination(
  destination: string,
): { user?: string; host: string } {
  const separator = destination.indexOf("@");
  return separator < 0 ? { host: destination } : {
    user: destination.slice(0, separator),
    host: destination.slice(separator + 1),
  };
}

function parseSshPort(value: string): number | undefined {
  const port = Number(value);
  if (/^[0-9]{1,5}$/.test(value) && port >= 1 && port <= 65535) return port;
}

async function readHostSshConfig(args: string[]): Promise<string> {
  const output = await new Deno.Command("/usr/bin/ssh", {
    args,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      HOME: Deno.env.get("HOME") ?? "",
    },
    stdin: "null",
    stderr: "null",
    stdout: "piped",
    signal: AbortSignal.timeout(5_000),
  }).output();
  if (!output.success) throw new Error("Cannot resolve the host SSH config");
  return new TextDecoder().decode(output.stdout);
}

interface SshIdentityContext {
  home?: string;
  hostname: string;
  originalHost: string;
  port: number;
  user: string;
  localUser?: string;
  localUid?: string;
  hostAlias?: string;
  localHost?: string;
}

export function expandSshIdentityTokens(
  value: string,
  context: SshIdentityContext,
): string {
  if (/\$\{[^}]*\}/.test(value)) {
    throw new Error(`Unsupported SSH IdentityFile token in ${value}`);
  }
  const tokens: Record<string, string | undefined> = {
    "%": "%",
    d: context.home,
    h: context.hostname,
    i: context.localUid,
    k: context.hostAlias ?? context.originalHost,
    L: context.localHost?.split(".")[0],
    l: context.localHost,
    n: context.originalHost,
    p: String(context.port),
    r: context.user,
    u: context.localUser,
  };
  const expanded = value.replace(/%(.|$)/gs, (_match, token: string) => {
    const replacement = tokens[token];
    if (replacement === undefined) {
      throw new Error(`Unsupported SSH IdentityFile token in ${value}`);
    }
    return replacement;
  });
  return context.home !== undefined && value.startsWith("~/")
    ? join(context.home, expanded.slice(2))
    : expanded;
}

export async function resolveHostSshTarget(
  destination: string,
  ports: {
    home?: string;
    localUser?: string;
    localUid?: string;
    localHost?: string;
    sshConfig?(args: string[]): Promise<string>;
  } = {},
  requestedPort?: number,
): Promise<
  { hostname: string; user: string; port: number; identityFiles: string[] }
> {
  const host = validateSshDestination(destination);
  const config = await (ports.sshConfig ?? readHostSshConfig)([
    "-T",
    "-G",
    ...(requestedPort === undefined ? [] : ["-p", String(requestedPort)]),
    "--",
    host,
  ]);
  const home = ports.home ?? Deno.env.get("HOME");
  const values = new Map<string, string>();
  const identityFiles: string[] = [];
  for (const line of config.split("\n")) {
    const separator = line.indexOf(" ");
    if (separator < 1) continue;
    const field = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (field === "identityfile") {
      if (value !== "none") identityFiles.push(value);
    } else if (field === "hostname" || field === "user" || field === "port") {
      if (values.has(field)) throw new Error("Invalid resolved SSH target");
      values.set(field, value);
    }
  }
  const hostname = values.get("hostname") ?? "";
  const user = values.get("user") ?? "";
  const port = parseSshPort(values.get("port") ?? "");
  if (
    !/^(?!-)(?:[A-Za-z0-9._-]{1,255}|[A-Fa-f0-9:]+(?:%[A-Za-z0-9._-]+)?)$/.test(
      hostname,
    ) ||
    !/^(?!-)[A-Za-z0-9._-]{1,128}$/.test(user) ||
    port === undefined
  ) {
    throw new Error("Invalid resolved SSH target");
  }
  const originalHost = splitSshDestination(host).host;
  const context: SshIdentityContext = {
    home,
    hostname,
    originalHost,
    port,
    user,
    localUser: ports.localUser ?? Deno.env.get("USER"),
    localUid: ports.localUid,
    hostAlias: originalHost,
    localHost: ports.localHost,
  };
  return {
    hostname,
    user,
    port,
    identityFiles: identityFiles.map((value) =>
      expandSshIdentityTokens(value, context)
    ),
  };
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

const defaultIdentities = [
  "id_rsa",
  "id_ecdsa",
  "id_ecdsa_sk",
  "id_ed25519",
  "id_ed25519_sk",
  "id_xmss",
  "id_dsa",
];

async function selectSshAuthKey(
  desired: DesiredSigning,
  identityFiles: readonly string[],
  destination: string,
  ports: SigningBrokerPorts,
): Promise<SigningKeyRef> {
  const hostSshDir = ports.hostSshDir ?? defaultHostSshDir();
  const allowed = desired.key.allowed ?? [desired.key];
  let refused: string | undefined;
  for (const identity of identityFiles) {
    const file = identity.endsWith(".pub") ? identity : `${identity}.pub`;
    const fingerprint = await resolveHostPublicKeyFingerprint(
      file,
      hostSshDir,
      {
        realPath: (path) => ports.realPath(path),
        stat: ports.stat ?? Deno.lstat,
        readFile: ports.readFile ?? Deno.readFile,
      },
    ).catch(() => undefined);
    if (!fingerprint) continue;
    if (allowed.some((ref) => ref.fingerprint === fingerprint)) {
      return chooseSigningKey(desired, fingerprint);
    }
    const isDefault = dirname(file) === hostSshDir &&
      defaultIdentities.includes(basename(file, ".pub"));
    if (!isDefault) refused ??= fingerprint;
  }
  if (refused) {
    const { source } = desired;
    const scope = source.kind === "default"
      ? "the server default"
      : `${source.kind} ${source.id}`;
    throw new Error(
      `SSH auth key ${refused} for ${destination} is not allowed by ${scope}`,
    );
  }
  return chooseSigningKey(desired, "default");
}

type OpenInvocation = (
  key: Uint8Array,
  sign: (data: Uint8Array, flags: number) => Promise<Uint8Array>,
  purpose: RestrictedAgentPurpose,
) => Promise<string>;

async function resolveSshAuthTarget(
  destination: string,
  desired: DesiredSigning,
  policy: BrokerPolicy,
  ports: SigningBrokerPorts,
  port?: number,
) {
  const { user: requestedUser, host: alias } = splitSshDestination(destination);
  const configured = policy.sshHost?.(alias);
  let target: Pick<SigningSshHost, "hostname" | "user" | "port">;
  let ref: SigningKeyRef;
  if (configured) {
    if (requestedUser !== undefined && requestedUser !== configured.user) {
      throw new Error(
        `SSH host alias ${alias} is configured for user ${configured.user}, not ${requestedUser}`,
      );
    }
    if (port !== undefined && port !== configured.port) {
      throw new Error(
        `SSH host alias ${alias} is configured for port ${configured.port}, not ${port}`,
      );
    }
    target = configured;
    ref = chooseSigningKey(desired, configured.fingerprint);
  } else {
    const resolved = await resolveHostSshTarget(
      destination,
      { sshConfig: ports.sshConfig },
      port,
    );
    target = resolved;
    ref = await selectSshAuthKey(
      desired,
      resolved.identityFiles,
      destination,
      ports,
    );
  }
  if (ref.holderID !== policy.localHolderID) {
    throw new Error(
      `SSH authentication for ${destination} requires an allowed local signing key`,
    );
  }
  return { target, ref };
}

/** Resolve a container's mounted checkout project, or undefined for directories outside mounts. */
export async function resolveSshAuthProject(
  rawCwd: string,
  mounts: readonly string[] | undefined,
  policy: Pick<BrokerPolicy, "project">,
  ports: SigningBrokerPorts,
): Promise<string | undefined> {
  if (!normalizedAbsolutePath(rawCwd)) {
    throw new Error("Invalid signing directory path");
  }
  if (mounts && !mounts.some((mount) => withinMount(mount, rawCwd))) {
    return undefined;
  }
  const cwd = await admitSigningDirectory(rawCwd, mounts, ports);
  const observed = await (ports.observedCheckout ?? observeGitCheckout)(cwd);
  if (!observed) return undefined;
  const [root, common] = await admitSigningPaths(
    [observed.root, observed.common],
    mounts,
    (path) => ports.realPath(path),
    "checkout",
    "git",
  );
  return policy.project({ root, common });
}

async function answerSshAuth(
  params: URLSearchParams,
  profile: SigningProfile,
  policy: BrokerPolicy,
  open: OpenInvocation,
  ports: SigningBrokerPorts,
): Promise<Response> {
  const destination = validateSshDestination(params.get("host") ?? "");
  const rawPort = params.get("port");
  const port = rawPort === null ? undefined : parseSshPort(rawPort);
  if (rawPort !== null && port === undefined) {
    throw new Error("Invalid SSH port");
  }
  const rawCwd = params.get("cwd") ?? "";
  const project = await resolveSshAuthProject(
    rawCwd,
    profile.mounts,
    policy,
    ports,
  );
  const desired = resolveBrokerSigningPolicy(project, profile.scope, policy);
  if (!desired) throw new Error(`no OTK signing key selected for ${rawCwd}`);
  const { target, ref } = await resolveSshAuthTarget(
    destination,
    desired,
    policy,
    ports,
    port,
  );
  const key = policy.pin(ref);
  if (!key) {
    throw new Error("Selected OTK signing key is no longer volunteered");
  }
  const publicKey = `${signingKeyType(key)} ${encodeBase64(key)}`;
  const purpose = "ssh-userauth";
  const socket = await open(key, function sign(data, flags) {
    return policy.sign(ref, data, flags, purpose);
  }, purpose);
  return reply(
    "auth",
    socket,
    target.hostname,
    target.user,
    String(target.port),
    publicKey,
  );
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
  open: OpenInvocation,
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
    (url.pathname !== "/sign" && url.pathname !== "/key" &&
      url.pathname !== "/ssh-auth")
  ) {
    return reply("error", "Unknown signing broker operation");
  }
  try {
    if (url.pathname === "/ssh-auth") {
      return await answerSshAuth(
        url.searchParams,
        profile,
        policy,
        open,
        ports,
      );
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
    const checkout = await admitSigningCheckout(
      {
        root: url.searchParams.get("root") ?? "",
        common: url.searchParams.get("common") ?? "",
      },
      profile.mounts,
      ports,
    );
    const project = policy.project(checkout);
    const desired = resolveBrokerSigningPolicy(project, profile.scope, policy);
    if (!desired) {
      return reply(
        "error",
        project || profile.scope
          ? `no OTK signing key selected for ${checkout.root}`
          : "Unknown signing checkout",
      );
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
    const purpose = "sshsig";
    const socket = await open(key, function sign(data, flags) {
      return policy.sign(ref, data, flags, purpose);
    }, purpose);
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
    purpose: RestrictedAgentPurpose,
  ) {
    const agent = await openRestrictedAgent(
      directory.path,
      key,
      sign,
      shutdown.signal,
      30_000,
      directory.validate,
      purpose,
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
      localHolderID: feature.holder.id,
      project(checkout) {
        return signingProject(
          checkout,
          (path) => policy.knownProject(user(), path),
        );
      },
      desired(project) {
        return policy.forScope(user(), { kind: "project", id: project });
      },
      desiredScope(scope) {
        return policy.forScope(user(), scope);
      },
      sshHost(alias) {
        return feature.sshHost(alias);
      },
      pin(ref) {
        return feature.pin(ref);
      },
      sign(ref, data, flags, purpose) {
        return feature.sign(ref, data, flags, purpose);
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
