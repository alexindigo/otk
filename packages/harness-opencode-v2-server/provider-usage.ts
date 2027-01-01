// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Files,
  ProviderQuotaBudget,
  ProviderQuotaEntry,
  ProviderQuotaSnapshot,
  ProviderQuotaWindow,
} from "@otk/contract";
import { parseJson } from "@otk/json";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { join } from "node:path";
import {
  type NativeTranscriptSource,
  withNativeTranscriptDb,
} from "./native-transcript-position.ts";
import {
  normalizeProviderAccount,
  parseClaudeAccountJson,
} from "./credential-identity.ts";

export const QUOTA_HTTP_TIMEOUT_MS = 6_000;
const expiredDetail = "Token expired - run the provider CLI to refresh";
const unavailableDetail = "Usage unavailable";

function object(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === "object" && raw !== null &&
      Object.getPrototypeOf(raw) === Object.prototype
    ? raw as Record<string, unknown>
    : undefined;
}
function finite(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}
function nonnegative(raw: unknown): number | undefined {
  const value = finite(raw);
  return value !== undefined && value >= 0 ? value : undefined;
}
function instant(raw: unknown): number | undefined {
  const value = typeof raw === "string" ? Date.parse(raw) : finite(raw);
  return value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}
function window(
  id: string,
  label: string,
  percent: unknown,
  reset: unknown,
  limited?: boolean,
): ProviderQuotaWindow[] {
  const value = finite(percent);
  if (value === undefined) return [];
  return [{
    id,
    label,
    usedPercent: Math.min(100, Math.max(0, value)),
    ...(instant(reset) ? { resetsAt: instant(reset) } : {}),
    ...(limited ? { detail: "Rate limited" } : {}),
  }];
}
function unavailable(
  providerID: string,
  label: string,
  state: ProviderQuotaEntry["state"] = "unavailable",
  detail = unavailableDetail,
): ProviderQuotaEntry {
  return { providerID, label, state, windows: [], detail };
}

export function normalizeOpenCodeUsageLimits(
  raw: unknown,
  now: number,
): ProviderQuotaEntry {
  const value = object(raw);
  if (!value || !Array.isArray(value.budgets)) {
    return unavailable("opencode", "OpenCode Console");
  }
  const go = object(value.go);
  const windows = ([
    ["rolling", "Rolling"],
    ["weekly", "Weekly"],
    ["monthly", "Monthly"],
  ] as const).flatMap(([id, label]) => {
    const meter = object(go?.[id]);
    return window(
      id,
      label,
      meter?.percent,
      meter?.resetsAt,
      meter?.limited === true,
    );
  });
  const budgets: ProviderQuotaBudget[] = value.budgets.flatMap((raw, index) => {
    const row = object(raw);
    const spent = nonnegative(row?.spent), limit = nonnegative(row?.limit);
    if (spent === undefined || limit === undefined) return [];
    return [{
      id: `budget-${index}`,
      label: row?.scope === "combined"
        ? "Shared monthly budget"
        : "Monthly budget",
      spent,
      limit,
      currency: "USD",
      ...(instant(row?.resetsAt) ? { resetsAt: instant(row?.resetsAt) } : {}),
      ...(row?.scope === "each" || row?.scope === "combined"
        ? { scope: row.scope }
        : {}),
    }];
  });
  return {
    providerID: "opencode",
    label: go ? "OpenCode Console & Go" : "OpenCode Console",
    state: "ready",
    observedAt: now,
    windows,
    budgets,
  };
}

export function normalizeClaudeOAuthUsage(
  raw: unknown,
  now: number,
): ProviderQuotaEntry {
  const value = object(raw);
  const windows = ([
    ["five_hour", "5 hour"],
    ["seven_day", "7 day"],
    ["seven_day_opus", "7 day Opus"],
    ["seven_day_sonnet", "7 day Sonnet"],
  ] as const).flatMap(([id, label]) => {
    const meter = object(value?.[id]);
    return window(id, label, meter?.utilization, meter?.resets_at);
  });
  const extra = object(value?.extra_usage);
  const spent = nonnegative(extra?.used_credits);
  const limit = nonnegative(extra?.monthly_limit);
  const budgets = spent !== undefined && limit !== undefined
    ? [{
      id: "extra",
      label: "Extra usage",
      spent: spent / 100,
      limit: limit / 100,
      currency: "USD",
    }]
    : [];
  return windows.length || budgets.length
    ? {
      providerID: "claude-agent",
      label: "Claude",
      state: "ready",
      observedAt: now,
      windows,
      budgets,
    }
    : unavailable("claude-agent", "Claude");
}

export function normalizeCodexUsage(
  raw: unknown,
  now: number,
): ProviderQuotaEntry {
  const value = object(raw);
  const rate = object(value?.rate_limit);
  const windows = ([
    ["primary_window", "Primary window"],
    ["secondary_window", "Secondary window"],
  ] as const).flatMap(([id, label]) => {
    const meter = object(rate?.[id]);
    const reset = nonnegative(meter?.reset_at);
    const after = nonnegative(meter?.reset_after_seconds);
    return window(
      id,
      label,
      meter?.used_percent,
      reset !== undefined
        ? reset * 1000
        : after !== undefined
        ? now + after * 1000
        : undefined,
    );
  });
  const rawBalance = object(value?.credits)?.balance;
  const balance = nonnegative(
    typeof rawBalance === "string" && rawBalance.trim()
      ? Number(rawBalance)
      : rawBalance,
  );
  const plan = normalizeProviderAccount({ plan: value?.plan_type })?.plan;
  return windows.length || balance !== undefined
    ? {
      providerID: "openai",
      label: "OpenAI / Codex",
      state: "ready",
      observedAt: now,
      ...(plan ? { plan } : {}),
      windows,
      // A remaining balance is not a spent/limit budget.
      ...(balance !== undefined
        ? { detail: `Credits remaining: ${balance}` }
        : {}),
    }
    : unavailable("openai", "OpenAI / Codex");
}

/** All credential-bearing values below this line stay inside the adapter. */
interface UsageCredential {
  type: "oauth" | "key";
  access?: string;
  expires?: number;
  accountID?: string;
}
export function parseUsageCredential(
  raw: unknown,
): UsageCredential | undefined {
  const value = object(raw);
  if (value?.type === "key") return { type: "key" };
  if (
    value?.type !== "oauth" || typeof value.access !== "string" || !value.access
  ) return;
  const accountID = object(value.metadata)?.accountID;
  // Headers use the native opaque ID, never the display identity.
  return {
    type: "oauth",
    access: value.access,
    expires: finite(value.expiresAt) ?? finite(value.expires),
    ...(typeof accountID === "string" && /^[\w-]{1,256}$/.test(accountID)
      ? { accountID }
      : {}),
  };
}
async function readCredential(
  source: NativeTranscriptSource | undefined,
  provider: string,
  signal: AbortSignal,
): Promise<UsageCredential | undefined> {
  if (!source) return;
  return await withNativeTranscriptDb(source, signal, function credential(sql) {
    try {
      // Match V2's selected connection, including its legacy nullable active flag.
      // Selecting before inspecting type prevents borrowing an inactive OAuth login.
      const row = sql.prepare(
        "SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC LIMIT 1",
      ).get(provider);
      return typeof row?.value === "string"
        ? parseUsageCredential(parseJson(row.value))
        : undefined;
    } catch {
      return undefined;
    }
  }, () => undefined);
}

const MAX_PROVIDER_HOME_FILE_BYTES = 1024 * 1024;

function sameHomeEntry(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

interface ProviderHomePath {
  root: string;
  mappedRoot: string;
  mappedFile: string;
  expected: string;
  rootInfo: Stats;
  parent?: { path: string; info: Stats };
}

function providerHomePath(
  mappedRoot: string,
  mappedFile: string,
  name: ".claude.json" | ".claude/.credentials.json",
): ProviderHomePath | undefined {
  const root = realpathSync(mappedRoot);
  const expected = join(root, name);
  if (realpathSync(mappedFile) !== expected) return;
  const rootInfo = lstatSync(root);
  if (!rootInfo.isDirectory()) return;
  const parent = name === ".claude/.credentials.json"
    ? { path: join(root, ".claude"), info: lstatSync(join(root, ".claude")) }
    : undefined;
  if (parent && !parent.info.isDirectory()) return;
  if (!lstatSync(expected).isFile()) return;
  return { root, mappedRoot, mappedFile, expected, rootInfo, parent };
}

/** Validate the held source itself, not a pathname checked before open. */
export function verifyProviderHomeDescriptor(
  fd: number,
  expected: string,
  signal: AbortSignal,
): boolean {
  signal.throwIfAborted();
  const actual = readlinkSync(`/proc/${Deno.pid}/fd/${fd}`);
  signal.throwIfAborted();
  return actual === expected;
}

function verifyProviderHomePath(
  path: ProviderHomePath,
  fd: number,
  signal: AbortSignal,
): boolean {
  if (!verifyProviderHomeDescriptor(fd, path.expected, signal)) {
    return false;
  }
  const held = fstatSync(fd);
  const entry = lstatSync(path.expected);
  return held.isFile() && held.size <= MAX_PROVIDER_HOME_FILE_BYTES &&
    entry.isFile() && sameHomeEntry(entry, held) &&
    realpathSync(path.mappedRoot) === path.root &&
    realpathSync(path.mappedFile) === path.expected &&
    sameHomeEntry(lstatSync(path.root), path.rootInfo) &&
    (!path.parent || (
      lstatSync(path.parent.path).isDirectory() &&
      sameHomeEntry(lstatSync(path.parent.path), path.parent.info)
    ));
}

function readBoundedProviderHomeFile(
  fd: number,
  signal: AbortSignal,
): string | undefined {
  const bytes = new Uint8Array(MAX_PROVIDER_HOME_FILE_BYTES + 1);
  let size = 0;
  while (size < bytes.length) {
    signal.throwIfAborted();
    const count = readSync(fd, bytes, size, bytes.length - size, null);
    if (!count) break;
    size += count;
  }
  return size > MAX_PROVIDER_HOME_FILE_BYTES
    ? undefined
    : new TextDecoder().decode(bytes.subarray(0, size));
}

/** Only declared, mapped container-home files. Never fall back to host HOME. */
export async function readProviderHomeFile(
  home: string | undefined,
  files: Files | undefined,
  name: ".claude.json" | ".claude/.credentials.json",
  signal: AbortSignal,
): Promise<string | undefined> {
  signal.throwIfAborted();
  if (!home || !files) return;
  try {
    const [root, mapped] = await Promise.all([
      files.local({ path: home }, { signal }),
      files.local({ path: join(home, name) }, { signal }),
    ]);
    signal.throwIfAborted();
    const path = providerHomePath(root.path, mapped.path, name);
    if (!path) return;
    const fd = openSync(
      path.expected,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > MAX_PROVIDER_HOME_FILE_BYTES) return;
      if (!verifyProviderHomePath(path, fd, signal)) return;
      const result = readBoundedProviderHomeFile(fd, signal);
      if (!verifyProviderHomePath(path, fd, signal)) return;
      return result;
    } finally {
      closeSync(fd);
    }
  } catch {
    signal.throwIfAborted();
    return undefined;
  }
}
export async function readClaudeAccount(
  home: string | undefined,
  files: Files | undefined,
  signal: AbortSignal,
) {
  const raw = await readProviderHomeFile(home, files, ".claude.json", signal);
  return raw === undefined ? undefined : parseClaudeAccountJson(raw);
}

export interface ProviderUsageSource {
  native?: NativeTranscriptSource;
  home?: string;
  files?: Files;
  nativeLimits(signal: AbortSignal): Promise<unknown>;
  fetch?: typeof fetch;
  now?: () => number;
}

async function fetchQuota(
  fetcher: typeof fetch,
  url: string,
  headers: HeadersInit,
  signal: AbortSignal,
): Promise<unknown> {
  const response = await fetcher(url, {
    method: "GET",
    headers,
    signal,
    redirect: "error",
    credentials: "omit",
  });
  if (!response.ok) {
    await response.body?.cancel();
    // Do not read or preserve upstream error bodies (which may echo secrets).
    throw new Error(unavailableDetail);
  }
  const value: unknown = await response.json();
  signal.throwIfAborted();
  return value;
}
export function quotaTokenExpired(
  expires: number | undefined,
  now: number,
): boolean {
  return expires !== undefined && expires !== 0 && expires <= now;
}
async function readClaudeUsage(
  source: ProviderUsageSource,
  now: number,
  signal: AbortSignal,
): Promise<ProviderQuotaEntry> {
  const raw = await readProviderHomeFile(
    source.home,
    source.files,
    ".claude/.credentials.json",
    signal,
  );
  const value = raw ? object(object(parseJson(raw))?.claudeAiOauth) : undefined;
  const access = value?.accessToken;
  if (typeof access !== "string" || !access) {
    return unavailable(
      "claude-agent",
      "Claude",
      "unavailable",
      "Sign in required",
    );
  }
  const expires = finite(value?.expiresAt) ?? finite(value?.expires);
  if (quotaTokenExpired(expires, now)) {
    return unavailable("claude-agent", "Claude", "expired", expiredDetail);
  }
  const [usage, account] = await Promise.all([
    fetchQuota(
      source.fetch ?? fetch,
      "https://api.anthropic.com/api/oauth/usage",
      {
        Authorization: `Bearer ${access}`,
        "anthropic-beta": "oauth-2025-04-20",
      },
      signal,
    ),
    readClaudeAccount(source.home, source.files, signal),
  ]);
  return {
    ...normalizeClaudeOAuthUsage(usage, now),
    ...(account ? { account } : {}),
  };
}
async function readCodexUsage(
  source: ProviderUsageSource,
  now: number,
  signal: AbortSignal,
): Promise<ProviderQuotaEntry> {
  const credential = await readCredential(source.native, "openai", signal);
  if (!credential?.access) {
    return unavailable(
      "openai",
      "OpenAI / Codex",
      "unavailable",
      "Sign in required",
    );
  }
  if (quotaTokenExpired(credential.expires, now)) {
    return unavailable("openai", "OpenAI / Codex", "expired", expiredDetail);
  }
  return normalizeCodexUsage(
    await fetchQuota(
      source.fetch ?? fetch,
      "https://chatgpt.com/backend-api/wham/usage",
      {
        Authorization: `Bearer ${credential.access}`,
        ...(credential.accountID
          ? { "chatgpt-account-id": credential.accountID }
          : {}),
      },
      signal,
    ),
    now,
  );
}
async function readConsoleUsage(
  source: ProviderUsageSource,
  now: number,
  signal: AbortSignal,
): Promise<ProviderQuotaEntry> {
  const credential = await readCredential(source.native, "opencode", signal);
  if (!credential) return unavailable("opencode", "OpenCode Console");
  if (credential.type === "oauth") {
    if (quotaTokenExpired(credential.expires, now)) {
      return unavailable(
        "opencode",
        "OpenCode Console",
        "expired",
        expiredDetail,
      );
    }
    // Stock V2 resolves (and refreshes) OAuth within five minutes of expiry.
    // Refuse that read, including the HTTP deadline, rather than inducing refresh.
    if (
      credential.expires === undefined ||
      credential.expires !== 0 &&
        credential.expires <= now + 300_000 + QUOTA_HTTP_TIMEOUT_MS
    ) {
      return unavailable(
        "opencode",
        "OpenCode Console",
        "unavailable",
        "Usage unavailable - run the provider CLI to renew sign-in",
      );
    }
  }
  return normalizeOpenCodeUsageLimits(await source.nativeLimits(signal), now);
}
/** Independent sources, one bounded on-demand read, no refresh grants or writes. */
export async function collectProviderUsage(
  source: ProviderUsageSource,
  signal: AbortSignal,
): Promise<ProviderQuotaSnapshot> {
  const now = (source.now ?? Date.now)();
  const tasks = [
    ["opencode", "OpenCode Console", readConsoleUsage],
    ["claude-agent", "Claude", readClaudeUsage],
    ["openai", "OpenAI / Codex", readCodexUsage],
  ] as const;
  const entries = await Promise.all(tasks.map(async ([id, label, read]) => {
    try {
      const bounded = AbortSignal.any([
        signal,
        AbortSignal.timeout(QUOTA_HTTP_TIMEOUT_MS),
      ]);
      bounded.throwIfAborted();
      return await read(source, now, bounded);
    } catch {
      signal.throwIfAborted();
      return unavailable(id, label);
    }
  }));
  return { observedAt: now, entries };
}
