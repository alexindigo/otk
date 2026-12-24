// SPDX-License-Identifier: LGPL-3.0-only
import type { Call, SessionTransferCapability } from "@otk/contract";
import { OpenCode } from "@opencode/client";
import { isAbsolute, join, relative } from "@std/path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { V2Catalogs } from "./catalogs.ts";
import { catalogReaders } from "./catalog-readers.ts";
import {
  errorTag,
  type OpenCodeClient,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import { serviceHeaders } from "./discovery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import type { Messages } from "./messages.ts";
import { millis } from "./metadata.ts";
import { nativeApplied } from "./selection.ts";
import { parkedShellResult, type V2Shells } from "./shells.ts";

const PAGE_LIMIT = 200;
export const DEFAULT_EXPORT_TIMEOUT_MS = 120_000;
export const DEFAULT_IMPORT_TIMEOUT_MS = 120_000;

export interface TransferWitness {
  messageCount: number;
  lastMessageID: string | null;
  timeUpdated: number;
  childIDs: readonly string[];
}

export interface TransferSessionSummary {
  id: string;
  parentID?: string;
  directory: string;
  title?: string;
  timeCreated: number;
  timeUpdated: number;
  archived?: boolean;
}

export interface TransferAvailableModel {
  provider: string;
  model: string;
  variants: readonly string[];
}

export interface TransferEffectiveSelection {
  agent?: string;
  model?: { provider: string; model: string };
  variant?: string;
}

export interface TransferQuiescenceResult {
  idle: boolean;
  blocked: boolean;
  reason?: string;
  directory: string;
  parentID?: string;
  effectiveSelection: TransferEffectiveSelection;
  witness: TransferWitness;
}

export interface TransferExportResult {
  payload: unknown;
  directory: string;
  witness: TransferWitness;
}

export type TransferImportOutcome =
  | "imported"
  | "conflict-existing"
  | "conflict-message"
  | "rejected"
  | "unknown";

export interface TransferImportResult {
  outcome: TransferImportOutcome;
  reason?: string;
}

export interface SessionTransferDeps {
  client: () => V2Client;
  catalogs?: () => V2Catalogs | undefined;
  messages?: () => Messages | undefined;
  shells?: () => V2Shells | undefined;
  credentials?: {
    root: string;
    database: string;
    write(path: string, run: (db: Pick<DatabaseSync, "prepare">) => void): void;
    changed(): void;
  };
  exportTimeoutMs?: number;
  importTimeoutMs?: number;
}

export interface MessageScanSummary {
  messageCount: number;
  lastMessageID: string | null;
  unsettledAssistant: boolean;
  runningShellIDs: readonly string[];
  runningCompaction: boolean;
}

export interface QuiescenceFacts {
  isActive: boolean;
  busyClock: boolean;
  stagedRevert: boolean;
  unsettledAssistant: boolean;
  runningCompaction: boolean;
  runningShellMessageCount: number;
  liveShellCount: number;
  activeInboxCount: number;
  parkedInboxCount: number;
  runningLiveJobCount: number;
  unconsumedJobCount: number;
  activeScheduleCount: number;
  inboxUnsupported?: boolean;
}

export type ImportResponseClassification =
  | { kind: "imported" }
  | { kind: "conflict"; reason?: string }
  | { kind: "conflict-message"; reason?: string }
  | { kind: "rejected"; reason?: string }
  | { kind: "unknown"; reason?: string };

type CatalogLike = {
  providers: readonly {
    id: string;
    availability?: "automatic" | "enabled" | "disabled";
    models: readonly {
      id: string;
      variants: readonly string[];
    }[];
  }[];
};

type ScheduleEntry = {
  id?: string;
  status?: string;
};

type JobEntry = Awaited<
  ReturnType<OpenCodeClient["experimental"]["job"]["list"]>
>[number];

function* errorCauses(cause: unknown): Generator<object> {
  const seen = new Set<object>();
  while (cause && typeof cause === "object" && !seen.has(cause)) {
    seen.add(cause);
    yield cause;
    cause = Reflect.get(cause, "cause");
  }
}

function httpStatus(error: unknown): number | undefined {
  for (const value of errorCauses(error)) {
    if (value instanceof V2HttpFailure) return value.status;
    const status = Reflect.get(value, "status");
    if (typeof status === "number") return status;
    const facts = Reflect.get(value, "facts");
    if (facts && typeof facts === "object") {
      const factStatus = Reflect.get(facts, "status");
      if (typeof factStatus === "number") return factStatus;
    }
  }
  return undefined;
}

function isForbiddenError(error: unknown): boolean {
  if (errorTag(error) === "ForbiddenError") return true;
  if (httpStatus(error) === 403) return true;
  for (const value of errorCauses(error)) {
    if (
      value instanceof V2HttpFailure &&
      (value._tag === "ForbiddenError" ||
        value.detail.kind === "ForbiddenError")
    ) {
      return true;
    }
  }
  return false;
}

function isUnsupportedRouteError(error: unknown): boolean {
  if (error instanceof V2MissingSession) return false;
  if (errorTag(error) === "SessionNotFoundError") return false;
  const status = httpStatus(error);
  return status === 404 || status === 405 || status === 501;
}

function extractBodyReason(body: unknown): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const message = Reflect.get(body, "message");
  if (typeof message === "string" && message.trim()) return message.trim();
  const error = Reflect.get(body, "error");
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const nested = Reflect.get(error, "message");
    if (typeof nested === "string" && nested.trim()) return nested.trim();
  }
  return undefined;
}

function extractErrorReason(error: unknown): string | undefined {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return extractBodyReason(error);
}

function endpointURL(base: string, path: string): URL {
  const baseUrl = new URL(base);
  if (!baseUrl.pathname.endsWith("/")) baseUrl.pathname += "/";
  return new URL(path.replace(/^\/+/, ""), baseUrl);
}

function sortTransferSessionsAscending(
  items: Iterable<TransferSessionSummary>,
): TransferSessionSummary[] {
  // V2 native IDs descend over time, so the listing's ID order is not chronology.
  const ordered = [...items].sort((a, b) =>
    a.timeCreated - b.timeCreated || b.id.localeCompare(a.id)
  );
  const pending = new Map(ordered.map((item) => [item.id, item]));
  const result: TransferSessionSummary[] = [];
  for (const item of ordered) {
    // A tied ancestor must win even if its ID would sort after this item.
    const lineage: TransferSessionSummary[] = [];
    let current = pending.get(item.id);
    while (current) {
      lineage.push(current);
      pending.delete(current.id);
      const parent = current.parentID
        ? pending.get(current.parentID)
        : undefined;
      current = parent?.timeCreated === item.timeCreated ? parent : undefined;
    }
    for (const session of lineage.reverse()) result.push(session);
  }
  return result;
}

/** Enumerate all native sessions in ascending order, deduplicated across directories and projects. */
export async function listNativeSessions(
  client: V2Client,
  signal?: AbortSignal,
): Promise<{ items: readonly TransferSessionSummary[] }> {
  const byID = new Map<string, TransferSessionSummary>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await client.read(
      (api) =>
        api.session.list(
          cursor
            ? { cursor, limit: PAGE_LIMIT }
            : { limit: PAGE_LIMIT, order: "asc" },
          { signal },
        ),
      signal,
      "background",
    );
    for (const raw of page.data) {
      const id = ids.encode(raw.id);
      byID.set(id, {
        id,
        ...(raw.parentID ? { parentID: ids.encode(raw.parentID) } : {}),
        directory: raw.location.directory,
        ...(raw.title !== undefined ? { title: raw.title } : {}),
        timeCreated: millis(raw.time.created),
        timeUpdated: millis(raw.time.updated),
        ...(raw.time.archived ? { archived: true } : {}),
      });
    }
    const next = page.cursor.next ?? undefined;
    if (next && (seenCursors.has(next) || !page.data.length)) {
      throw new Error("Native session list cursor did not advance");
    }
    if (next) seenCursors.add(next);
    cursor = next;
  } while (cursor);
  return { items: sortTransferSessionsAscending(byID.values()) };
}

/** Collect direct child OTK session IDs in deterministic sorted order for witness matching. */
export async function listDirectChildIDs(
  client: V2Client,
  nativeID: string,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const children = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await client.read(
      (api) =>
        api.session.list(
          cursor
            ? { cursor, limit: PAGE_LIMIT }
            : { parentID: nativeID, limit: PAGE_LIMIT, order: "asc" },
          { signal },
        ),
      signal,
      "background",
    );
    for (const raw of page.data) {
      children.add(ids.encode(raw.id));
    }
    const next = page.cursor.next ?? undefined;
    if (next && (seenCursors.has(next) || !page.data.length)) {
      throw new Error("Native child session cursor did not advance");
    }
    if (next) seenCursors.add(next);
    cursor = next;
  } while (cursor);
  return [...children].sort();
}

/** Scan all native messages in ascending order to build witness counts and detect unsettled turns. */
export async function scanSessionMessages(
  client: V2Client,
  nativeID: string,
  signal?: AbortSignal,
): Promise<MessageScanSummary> {
  const seenCursors = new Set<string>();
  const seenIDs = new Set<string>();
  const runningShellIDs: string[] = [];
  let messageCount = 0;
  let lastMessageID: string | null = null;
  let unsettledAssistant = false;
  let runningCompaction = false;
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await client.read(
      (api) =>
        api.message.list(
          cursor
            ? { sessionID: nativeID, cursor, limit: PAGE_LIMIT }
            : { sessionID: nativeID, order: "asc", limit: PAGE_LIMIT },
          { signal },
        ),
      signal,
      "background",
    );
    for (const msg of page.data) {
      if (seenIDs.has(msg.id)) continue;
      seenIDs.add(msg.id);
      messageCount++;
      lastMessageID = msg.id;
      if (msg.type === "assistant" && msg.time.completed === undefined) {
        unsettledAssistant = true;
      } else if (msg.type === "shell" && msg.status === "running") {
        runningShellIDs.push(msg.shellID);
      } else if (msg.type === "compaction" && msg.status === "running") {
        runningCompaction = true;
      }
    }
    const next = page.cursor.next ?? undefined;
    if (next && (seenCursors.has(next) || !page.data.length)) {
      throw new Error("Native message list cursor did not advance");
    }
    if (next) seenCursors.add(next);
    cursor = next;
  } while (cursor);
  return {
    messageCount,
    lastMessageID,
    unsettledAssistant,
    runningShellIDs,
    runningCompaction,
  };
}

/** Classify native session quiescence into idle, transiently busy, or permanently blocked. */
export function classifyQuiescence(
  facts: QuiescenceFacts,
): { idle: boolean; blocked: boolean; reason?: string } {
  if (facts.isActive) {
    return {
      idle: false,
      blocked: false,
      reason: "Session is currently active",
    };
  }
  if (facts.unsettledAssistant) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled assistant turn",
    };
  }
  if (facts.runningCompaction) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled compaction",
    };
  }
  if (facts.busyClock) {
    return {
      idle: false,
      blocked: false,
      reason: "Session execution is running",
    };
  }
  if (facts.liveShellCount > 0) {
    return {
      idle: false,
      blocked: false,
      reason: "Session has a running shell command",
    };
  }
  if (facts.runningShellMessageCount > 0) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has an unsettled shell command",
    };
  }
  if (facts.activeInboxCount > 0) {
    return {
      idle: false,
      blocked: false,
      reason: "Session has pending native inbox items",
    };
  }
  if (facts.runningLiveJobCount > 0) {
    return {
      idle: false,
      blocked: false,
      reason: "Session has a running background job",
    };
  }
  if (facts.stagedRevert) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has a staged uncommitted revert",
    };
  }
  if (facts.parkedInboxCount > 0) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has unconsumed native inbox items",
    };
  }
  if (facts.unconsumedJobCount > 0) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has an unconsumed background job",
    };
  }
  if (facts.activeScheduleCount > 0) {
    return {
      idle: false,
      blocked: true,
      reason: "Session has an active native schedule",
    };
  }
  if (facts.inboxUnsupported) {
    return {
      idle: false,
      blocked: true,
      reason: "Cannot verify native session inbox (unsupported route)",
    };
  }
  return { idle: true, blocked: false };
}

type TransferInboxRead =
  | { state: "available"; items: readonly unknown[] }
  | { state: "unsupported" };

async function readInboxItems(
  deps: SessionTransferDeps,
  client: V2Client,
  sessionID: string,
  nativeID: string,
  signal?: AbortSignal,
): Promise<TransferInboxRead> {
  const reader = deps.messages?.();
  if (reader) {
    const inbox = await reader.inbox(sessionID, signal ?? client.signal);
    return inbox.state === "available"
      ? { state: "available", items: inbox.items }
      : { state: "unsupported" };
  }
  try {
    const items = await client.read(
      (api) => api.session.inbox.list({ sessionID: nativeID }, { signal }),
      signal,
      "background",
    );
    return { state: "available", items };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isUnsupportedRouteError(error)) return { state: "unsupported" };
    throw error;
  }
}

async function readLiveShellIDs(
  deps: SessionTransferDeps,
  client: V2Client,
  nativeID: string,
  location: { directory: string; workspaceID?: string },
  queryNative: boolean,
  signal?: AbortSignal,
): Promise<Set<string>> {
  const live = new Set<string>(deps.shells?.()?.keys(nativeID) ?? []);
  if (!queryNative) return live;
  try {
    const list = await client.read(
      (api) => api.shell.list({ location }, { signal }),
      signal,
      "background",
    );
    for (const info of list.data) {
      if (info.status === "running" && info.metadata.sessionID === nativeID) {
        live.add(info.id);
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!isUnsupportedRouteError(error)) throw error;
  }
  return live;
}

async function readLegacySchedules(
  client: V2Client,
  nativeID: string,
  signal?: AbortSignal,
): Promise<readonly ScheduleEntry[]> {
  const url = endpointURL(
    client.service.endpoint.url,
    `/api/experimental/schedule?sessionID=${encodeURIComponent(nativeID)}`,
  );
  const response = await client.fetcher(url, {
    method: "GET",
    headers: serviceHeaders(client.service.endpoint),
    signal: AbortSignal.any([
      client.signal,
      ...(signal ? [signal] : []),
    ]),
  });
  if (response.status === 403 || response.status === 404) return [];
  if (!response.ok) {
    throw new V2HttpFailure(response.status, {
      message: `Failed to read schedules (${response.status})`,
    });
  }
  const body = await response.json().catch(() => undefined);
  const data = body && typeof body === "object"
    ? (body as { data?: unknown }).data
    : undefined;
  const items = Array.isArray(body) ? body : Array.isArray(data) ? data : [];
  return items.filter(
    (item): item is ScheduleEntry =>
      Boolean(item) && typeof item === "object" &&
      (item as ScheduleEntry).status !== "done",
  );
}

async function readNonTerminalSchedules(
  client: V2Client,
  nativeID: string,
  signal?: AbortSignal,
): Promise<readonly ScheduleEntry[]> {
  try {
    const automations = await client.read(
      (api) =>
        api.experimental.automation.list({ sessionID: nativeID }, { signal }),
      signal,
      "background",
    );
    return automations.filter((schedule) => schedule.status !== "done");
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isForbiddenError(error)) return [];
    if (isUnsupportedRouteError(error)) {
      return await readLegacySchedules(client, nativeID, signal);
    }
    throw error;
  }
}

/** Check native quiescence, resolve effective selection via nativeApplied, and build witness. */
export async function readSessionQuiescence(
  deps: SessionTransferDeps,
  input: { sessionID: string },
  signal?: AbortSignal,
): Promise<TransferQuiescenceResult> {
  const client = deps.client();
  const nativeID = ids.decode(input.sessionID);
  const active = await client.read(
    (api) => api.session.active({ signal }),
    signal,
    "background",
  );
  const isActive = Object.keys(active).includes(nativeID);
  const raw = await client.read(
    (api) => api.session.get({ sessionID: nativeID }, { signal }),
    signal,
    "background",
  );
  const [
    scan,
    childIDs,
    inboxItems,
    jobs,
    activeSchedules,
    effectiveSelection,
  ] = await Promise.all([
    scanSessionMessages(client, nativeID, signal),
    listDirectChildIDs(client, nativeID, signal),
    readInboxItems(deps, client, input.sessionID, nativeID, signal),
    client.read(
      (api) => api.experimental.job.list({ sessionID: nativeID }, { signal }),
      signal,
      "background",
    ),
    readNonTerminalSchedules(client, nativeID, signal),
    nativeApplied(
      client,
      raw,
      signal ? ({ signal } as Parameters<typeof nativeApplied>[2]) : undefined,
    ),
  ]);
  const needsShellProbe = scan.runningShellIDs.length > 0 ||
    jobs.some((job) => job.kind === "shell" && job.status === "running");
  const liveShellIDs = await readLiveShellIDs(
    deps,
    client,
    nativeID,
    raw.location,
    needsShellProbe,
    signal,
  );
  let activeInboxCount = 0;
  let parkedInboxCount = 0;
  if (inboxItems.state === "available") {
    for (const item of inboxItems.items) {
      if (parkedShellResult(item)) parkedInboxCount++;
      else activeInboxCount++;
    }
  }
  const isLiveRunningJob = (job: JobEntry): boolean =>
    job.status === "running" && (
      job.kind === "subagent"
        ? active[job.childSessionID] !== undefined
        : job.kind === "shell"
        ? liveShellIDs.has(job.shellID)
        : isActive
    );
  let runningLiveJobCount = 0;
  let unconsumedJobCount = 0;
  for (const job of jobs) {
    if (isLiveRunningJob(job)) runningLiveJobCount++;
    else unconsumedJobCount++;
  }
  const verdict = classifyQuiescence({
    isActive,
    busyClock: millis(raw.time.busy) > millis(raw.time.idle),
    stagedRevert: raw.revert != null,
    unsettledAssistant: scan.unsettledAssistant,
    runningCompaction: scan.runningCompaction,
    runningShellMessageCount: scan.runningShellIDs.length,
    liveShellCount: liveShellIDs.size,
    activeInboxCount,
    parkedInboxCount,
    runningLiveJobCount,
    unconsumedJobCount,
    activeScheduleCount: activeSchedules.length,
    inboxUnsupported: inboxItems.state === "unsupported",
  });
  return {
    ...verdict,
    directory: raw.location.directory,
    ...(raw.parentID ? { parentID: ids.encode(raw.parentID) } : {}),
    effectiveSelection,
    witness: {
      messageCount: scan.messageCount,
      lastMessageID: scan.lastMessageID,
      timeUpdated: millis(raw.time.updated),
      childIDs,
    },
  };
}

/** Flatten a ModelCatalog into available provider/model/variant entries, excluding disabled providers. */
export function availableModelsFromCatalog(
  catalog: CatalogLike,
): TransferAvailableModel[] {
  const items: TransferAvailableModel[] = [];
  for (const provider of catalog.providers) {
    if (provider.availability === "disabled") continue;
    for (const model of provider.models) {
      items.push({
        provider: provider.id,
        model: model.id,
        variants: [...model.variants],
      });
    }
  }
  return items;
}

/** Read available models for a directory via V2Catalogs.readAgentModels (or direct catalog reader). */
export async function readAvailableModels(
  deps: SessionTransferDeps,
  input: { directory: string },
  signal?: AbortSignal,
): Promise<{ items: readonly TransferAvailableModel[] }> {
  const catalogs = deps.catalogs?.();
  if (catalogs) {
    const { catalog } = await catalogs.readAgentModels(input.directory, signal);
    return { items: availableModelsFromCatalog(catalog) };
  }
  const client = deps.client();
  const reader = catalogReaders(() => client)["catalog.models"];
  if (!reader) throw new Error("Model catalog reader unavailable");
  const catalog = await reader(
    { directory: input.directory },
    signal ?? client.signal,
  );
  return { items: availableModelsFromCatalog(catalog) };
}

/** Export a full unsanitized session payload on the background lane with an explicit long timeout. */
export async function exportNativeSession(
  deps: SessionTransferDeps,
  input: { sessionID: string },
  signal?: AbortSignal,
): Promise<TransferExportResult> {
  const client = deps.client();
  const nativeID = ids.decode(input.sessionID);
  client.lifetime.throwIfAborted();
  client.signal.throwIfAborted();
  signal?.throwIfAborted();
  const timeoutMs = deps.exportTimeoutMs ??
    Math.max(client.requestms, DEFAULT_EXPORT_TIMEOUT_MS);
  const exportSignal = AbortSignal.any([
    client.signal,
    ...(signal ? [signal] : []),
    AbortSignal.timeout(timeoutMs),
  ]);
  const sdk = OpenCode.make({
    baseUrl: client.service.endpoint.url,
    headers: serviceHeaders(client.service.endpoint),
    fetch: (request, init) =>
      client.fetcher(request, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([exportSignal, init.signal])
          : exportSignal,
      }),
  });
  let exported: Awaited<
    ReturnType<OpenCodeClient["experimental"]["session"]["export"]>
  >;
  try {
    exported = await client.readiness.run(
      exportSignal,
      () =>
        sdk.experimental.session.export(
          { sessionID: nativeID, sanitize: false },
          { signal: exportSignal },
        ),
      "background",
    );
  } catch (error) {
    if (errorTag(error) === "SessionNotFoundError") {
      throw new V2MissingSession();
    }
    throw error;
  }
  const childIDs = await listDirectChildIDs(client, nativeID, signal);
  const last = exported.messages.at(-1);
  return {
    payload: exported,
    directory: exported.info.location.directory,
    witness: {
      messageCount: exported.messages.length,
      lastMessageID: last ? last.id : null,
      timeUpdated: millis(exported.info.time.updated),
      childIDs,
    },
  };
}

/** Classify a raw HTTP response from POST /api/experimental/session/import. */
export function classifyImportResponse(
  status: number,
  body: unknown,
): ImportResponseClassification {
  if (status >= 200 && status < 300) return { kind: "imported" };
  const reason = extractBodyReason(body);
  const tag = body && typeof body === "object"
    ? Reflect.get(body, "_tag")
    : undefined;
  if (
    status === 409 || tag === "ConflictError" || tag === "MessageConflictError"
  ) {
    if (tag === "MessageConflictError") {
      return { kind: "conflict-message", ...(reason ? { reason } : {}) };
    }
    return { kind: "conflict", ...(reason ? { reason } : {}) };
  }
  if (status === 400 || status === 404 || status === 422) {
    return { kind: "rejected", ...(reason ? { reason } : {}) };
  }
  if (status >= 500 || status === 408 || status === 429) {
    return { kind: "unknown", ...(reason ? { reason } : {}) };
  }
  return { kind: "unknown", ...(reason ? { reason } : {}) };
}

/** Import an exported session payload via POST /api/experimental/session/import with conflict probing. */
export async function importNativeSession(
  deps: SessionTransferDeps,
  input: { sessionID: string; payload: unknown; directory: string },
  signal?: AbortSignal,
): Promise<TransferImportResult> {
  const client = deps.client();
  const nativeID = ids.decode(input.sessionID);
  client.lifetime.throwIfAborted();
  client.signal.throwIfAborted();
  signal?.throwIfAborted();
  if (
    !input.payload || typeof input.payload !== "object" ||
    Array.isArray(input.payload)
  ) {
    return { outcome: "rejected", reason: "Invalid session export payload" };
  }
  const record = input.payload as Record<string, unknown>;
  const info = record.info;
  if (
    !info || typeof info !== "object" || Array.isArray(info) ||
    Reflect.get(info, "id") !== nativeID || !Array.isArray(record.messages)
  ) {
    return {
      outcome: "rejected",
      reason: "Session export payload does not match session ID",
    };
  }
  const timeoutMs = deps.importTimeoutMs ??
    Math.max(client.requestms, DEFAULT_IMPORT_TIMEOUT_MS);
  const importSignal = AbortSignal.any([
    client.signal,
    ...(signal ? [signal] : []),
    AbortSignal.timeout(timeoutMs),
  ]);
  const url = endpointURL(
    client.service.endpoint.url,
    "/api/experimental/session/import",
  );
  let response: Response;
  try {
    response = await client.fetcher(url, {
      method: "POST",
      headers: {
        ...serviceHeaders(client.service.endpoint),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        ...record,
        location: { directory: input.directory },
      }),
      signal: importSignal,
    });
  } catch (error) {
    if (signal?.aborted || client.lifetime.aborted) throw error;
    return {
      outcome: "unknown",
      reason: extractErrorReason(error) ?? "Session import request failed",
    };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const classified = classifyImportResponse(response.status, body);
  if (classified.kind === "imported") return { outcome: "imported" };
  if (classified.kind === "conflict-message") {
    return {
      outcome: "conflict-message",
      ...(classified.reason ? { reason: classified.reason } : {}),
    };
  }
  if (classified.kind === "rejected") {
    return {
      outcome: "rejected",
      ...(classified.reason ? { reason: classified.reason } : {}),
    };
  }
  if (classified.kind === "unknown") {
    return {
      outcome: "unknown",
      ...(classified.reason ? { reason: classified.reason } : {}),
    };
  }
  // Conflict (409 / ConflictError): probe session.get to distinguish an existing
  // session copy on target from a colliding message ID in another session.
  try {
    await client.read(
      (api) => api.session.get({ sessionID: nativeID }, { signal }),
      signal,
      "background",
    );
    return {
      outcome: "conflict-existing",
      ...(classified.reason ? { reason: classified.reason } : {}),
    };
  } catch (probeError) {
    if (signal?.aborted) throw probeError;
    if (
      probeError instanceof V2MissingSession ||
      errorTag(probeError) === "SessionNotFoundError" ||
      httpStatus(probeError) === 404
    ) {
      return {
        outcome: "conflict-message",
        ...(classified.reason ? { reason: classified.reason } : {}),
      };
    }
    return {
      outcome: "unknown",
      reason: extractErrorReason(probeError) ?? classified.reason ??
        "Failed to probe conflicting session",
    };
  }
}

/** Delete an unowned target-side session copy (204 -> removed: true, 404 -> removed: false). */
export async function removeUnownedNativeSession(
  client: V2Client,
  input: { sessionID: string },
  signal?: AbortSignal,
): Promise<{ removed: boolean }> {
  const nativeID = ids.decode(input.sessionID);
  signal?.throwIfAborted();
  try {
    const removed = (await client.effect(
      async (api) => {
        await api.session.remove({ sessionID: nativeID }, { signal });
        return true;
      },
      undefined,
      ["SessionNotFoundError"],
    )) === true;
    return { removed };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (httpStatus(error) === 404) return { removed: false };
    throw error;
  }
}

// Keep referenced accounts ahead of their state rows in the import transaction.
const credentialTables = [
  "credential",
  "account",
  "account_state",
  "control_account",
  "env_secret",
] as const;
type CredentialTable = (typeof credentialTables)[number];
type CredentialRows = { columns: string[]; rows: SQLInputValue[][] };
type CredentialSnapshot = {
  version: 1;
  tables: Partial<Record<CredentialTable, CredentialRows>>;
};

function sqlIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function credentialColumns(
  db: Pick<DatabaseSync, "prepare">,
  table: CredentialTable,
): string[] {
  const present = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(table);
  return present
    ? db.prepare(`PRAGMA table_info(${sqlIdentifier(table)})`).all()
      .map((column) => String(column.name))
    : [];
}

async function privateCredentialPath(
  { database, root }: NonNullable<SessionTransferDeps["credentials"]>,
): Promise<string> {
  const entry = relative(root, database);
  if (
    !entry || entry === ".." || entry.startsWith("../") || isAbsolute(entry)
  ) {
    throw new Error("Credential database is outside the container profile");
  }
  if (!(await Deno.lstat(root)).isDirectory) throw new Error();
  const path = join(await Deno.realPath(root), entry);
  if (!(await Deno.lstat(path)).isFile || await Deno.realPath(path) !== path) {
    throw new Error("Credential database is not a private regular file");
  }
  return path;
}

async function exportCredentials(
  source: NonNullable<SessionTransferDeps["credentials"]>,
  signal?: AbortSignal,
): Promise<{ payload?: unknown }> {
  signal?.throwIfAborted();
  let path: string;
  try {
    path = await privateCredentialPath(source);
  } catch (error) {
    // An unstarted source may not have a native database yet.
    if (error instanceof Deno.errors.NotFound) return {};
    throw new Error("Could not open the source provider credential database");
  }
  signal?.throwIfAborted();
  try {
    using db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    if (db.prepare("PRAGMA database_list").get()?.file !== path) {
      throw new Error();
    }
    db.exec("BEGIN");
    const tables: CredentialSnapshot["tables"] = {};
    for (const table of credentialTables) {
      const columns = credentialColumns(db, table);
      if (!columns.length) continue;
      const read = db.prepare(
        `SELECT ${columns.map(sqlIdentifier).join(", ")} FROM ${
          sqlIdentifier(table)
        }`,
      );
      read.setReadBigInts(true);
      const rows = read.all().map((row) =>
        columns.map((column) => row[column])
      );
      if (rows.length) tables[table] = { columns, rows };
    }
    db.exec("COMMIT");
    return Object.keys(tables).length
      ? { payload: { version: 1, tables } satisfies CredentialSnapshot }
      : {};
  } catch {
    throw new Error("Could not export provider credentials");
  }
}

function insertCredentialRows(
  db: Pick<DatabaseSync, "prepare">,
  table: CredentialTable,
  { columns, rows }: CredentialRows,
): void {
  const targetColumns = credentialColumns(db, table);
  if (!targetColumns.length) return;
  const shared = targetColumns.flatMap((name) => {
    const index = columns.indexOf(name);
    return index < 0 ? [] : [{ name, index }];
  });
  if (!shared.length) throw new Error();
  const insert = db.prepare(
    `INSERT INTO ${sqlIdentifier(table)} (${
      shared.map(({ name }) => sqlIdentifier(name)).join(", ")
    }) VALUES (${shared.map(() => "?").join(", ")}) ON CONFLICT DO NOTHING`,
  );
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== columns.length) throw new Error();
    insert.run(...shared.map(({ index }) => row[index]));
  }
}

async function importCredentials(
  deps: SessionTransferDeps,
  destination: NonNullable<SessionTransferDeps["credentials"]>,
  payload: unknown,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  try {
    const snapshot = payload as CredentialSnapshot;
    if (snapshot?.version !== 1 || !snapshot.tables) throw new Error();
    const path = await privateCredentialPath(destination);
    signal?.throwIfAborted();
    destination.write(path, (db) => {
      for (const table of credentialTables) {
        const source = snapshot.tables[table];
        if (source?.rows.length) insertCredentialRows(db, table, source);
      }
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error("Could not import provider credentials");
  }

  try {
    signal?.throwIfAborted();
    // Rebuild native location services so provider plugins see the new
    // accounts even when they were initialized before the database import.
    await deps.client().boundedEffect(
      (api) => api.location.reload({ signal }),
      deps.importTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS,
    );
    signal?.throwIfAborted();
    deps.catalogs?.()?.reset();
    destination.changed();
  } catch {
    signal?.throwIfAborted();
    throw new Error("Could not refresh providers after importing credentials");
  }
}

/** Construct the V2 sessions.transfer contract capability wired into OpencodeV2ServerAdapter. */
export function createSessionTransfer(deps: SessionTransferDeps): {
  listNativeSessions(
    input: Record<string, never>,
    call?: Call,
  ): Promise<{ items: readonly TransferSessionSummary[] }>;
  quiescence(
    input: { sessionID: string },
    call?: Call,
  ): Promise<TransferQuiescenceResult>;
  availableModels(
    input: { directory: string },
    call?: Call,
  ): Promise<{ items: readonly TransferAvailableModel[] }>;
  exportSession(
    input: { sessionID: string },
    call?: Call,
  ): Promise<TransferExportResult>;
  importSession(
    input: { sessionID: string; payload: unknown; directory: string },
    call?: Call,
  ): Promise<TransferImportResult>;
  exportCredentials?(
    input: Record<string, never>,
    call?: Call,
  ): Promise<{ payload?: unknown }>;
  importCredentials?(input: { payload: unknown }, call?: Call): Promise<void>;
  removeUnownedCopy(
    input: { sessionID: string },
    call?: Call,
  ): Promise<{ removed: boolean }>;
} {
  const credentials = deps.credentials;
  return {
    listNativeSessions: (_input, call) =>
      listNativeSessions(deps.client(), call?.signal),
    quiescence: (input, call) =>
      readSessionQuiescence(deps, input, call?.signal),
    availableModels: (input, call) =>
      readAvailableModels(deps, input, call?.signal),
    exportSession: (input, call) =>
      exportNativeSession(deps, input, call?.signal),
    importSession: (input, call) =>
      importNativeSession(deps, input, call?.signal),
    ...(credentials && {
      exportCredentials: (_input, call) =>
        exportCredentials(credentials, call?.signal),
      importCredentials: ({ payload }, call) =>
        importCredentials(deps, credentials, payload, call?.signal),
    }),
    removeUnownedCopy: (input, call) =>
      removeUnownedNativeSession(deps.client(), input, call?.signal),
  } satisfies SessionTransferCapability;
}
