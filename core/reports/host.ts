// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  EnvironmentView,
  MessagesSnapshotResult,
  PromptBlocked as ContractBlocked,
  PromptDeliveryFact,
  PromptReceipt as ContractReceipt,
  PromptSendInput,
  ProviderModelsResult,
  ReaderReadInput,
  Registration,
  ReportPort,
  RequestFact,
  SessionFact,
  SessionID,
  SessionIdentitiesInput,
  SessionModelsResult,
  SessionsListInput,
  SessionsLiveOutcomesResult,
  Settings,
  Storage,
  TranscriptReport,
  UsageReadInput,
} from "@otk/contract";
import {
  type Harness,
  type HarnessCore,
  HarnessError,
  type HarnessSink,
  type HarnessToolHost,
  type HydratePriority,
  isSessionNotFound,
  type TranscriptIngress,
} from "@otk/harness";
import { hostedFailure, operationResult } from "./contract-failure.ts";
import {
  type AgentColor,
  compareTranscriptVersion,
  type ContentSession,
  isCancellation,
  isProgressCode,
  isSessionID,
  type MessagePage,
  type ModelCatalog,
  type OperationContext,
  OperationFailure,
  type PermissionRequest,
  type PromptBlocked,
  type PromptInput,
  promptPost,
  type PromptReceipt,
  type SessionMetadata,
  StoppedError,
} from "@otk/protocol";
import {
  ReaderGenerations,
  type ReaderReadResult,
} from "../digest/reader-generations.ts";
import {
  createReportBridge,
  messageFactToMessage,
  type ReportBridge,
  type ReportBridgeOptions,
  requestFactToOp,
  sessionFactToMetadata,
} from "./bridge.ts";
import {
  decodeContractCheckpoint,
  encodeContractCheckpoint,
} from "./checkpoint.ts";
import {
  activePagePrompt,
  buildMessagePage,
  enrichPageTurns,
  foldCoveredCatchup,
  pagePrompt,
  PageQuestionCut,
  pageReplyRanges,
  pageTurnBoundaries,
  reportedAgentColors,
} from "./message-page.ts";
import { reportedPageRead } from "./page-read.ts";
import {
  directoryWorkspace,
  omitUndefined,
  optionalHistoryEntry,
  promptDelivery,
  promptEvidence,
  promptPartInput,
  submissionCorrelation,
  submissionReceipt,
  withdrawReceipt,
} from "./capability-data.ts";
import {
  additionalCapabilities,
  type Declare,
  declaredMembers,
} from "./legacy-capabilities.ts";
import {
  bindReportedReads,
  inventoryReferences,
  type ReportedReads,
} from "./reads.ts";
import {
  HostedRevisions,
  sessionIdentity,
  usageDetail,
} from "./hosted-reads.ts";
import { formRequest } from "./hosted-forms.ts";
import { hostedProviders } from "./hosted-providers.ts";
import { catalogAgentColor, hostedCatalogs } from "./hosted-catalogs.ts";
import { legacyRecordStorage } from "./legacy-record-storage.ts";
import { hostedCatalogSnapshots } from "./catalog-snapshots.ts";
import { publicReadFailure } from "./read-failure.ts";
import {
  importInstanceRecords,
  retireLegacyInstanceRecords,
} from "./instance-storage.ts";

type HostedContextPorts = Pick<Context, "storage" | "catalogSnapshots">;

/** Convert live contract permission facts without filtering through retained views. */
export function permissionFactsToRequests(
  session: SessionID,
  items: readonly RequestFact[],
  now: number,
): PermissionRequest[] {
  return items.flatMap(function permission(fact) {
    const op = requestFactToOp(fact.ownerSessionID ?? session, fact, now);
    return op?.op === "permission.upsert" ? [omitUndefined(op.request)] : [];
  });
}

export interface ContractHostOptions {
  adapterStorage?(): Storage;
  externalTools?: Harness["capabilities"]["externalTools"];
  adapter(report: ReportPort, ports: HostedContextPorts): Adapter;
  registration: Pick<
    Registration,
    "kind" | "check" | "reader" | "sessionCodes" | "supportsSettlement"
  >;
  environment: EnvironmentView | (() => EnvironmentView | undefined);
  settings: Settings;
  sink?: HarnessSink;
  publication: TranscriptIngress;
  /** The instance owns worker shutdown, including across placement detach. */
  startDigest?(): Promise<void>;
  digest?:
    & Pick<
      import("@otk/harness").DigestPort,
      "scope" | "release" | "hydrate"
    >
    & {
      readonly managedReader?: boolean;
      readMember?(
        input: ReaderReadInput,
        signal: AbortSignal,
      ): Promise<ReaderReadResult>;
      readerConnecting?(): void;
      readerStatus?(ready: boolean, replace?: boolean): void;
      observeReaderInitialComplete?(listener: () => void): () => void;
      observeRemoval?(id: string, metadata?: SessionMetadata): void;
      observeMetadata?(row: SessionMetadata, previous?: SessionMetadata): void;
      observeTranscript?(report: TranscriptReport, row?: SessionMetadata): void;
      attention?(id: string): void;
      observeProjectPopulation?(directory: string): void;
      withRemovalIntent?(
        id: string,
        remove: () => Promise<void>,
      ): Promise<void>;
    };
  bridgeDeps: Pick<
    ReportBridgeOptions,
    "now" | "diagnostic" | "recoveryPolicy"
  >;
  reader?: Omit<
    ConstructorParameters<typeof ReaderGenerations>[0],
    "name" | "capability" | "diagnostic"
  >;
}

function hostedCall(
  signal: AbortSignal,
  operation: OperationContext | undefined,
  diagnostic: ReportBridgeOptions["diagnostic"],
): Call {
  if (!operation) return { signal };
  return {
    signal: operation.signal,
    operation: {
      intent: operation.key.key,
      ...(operation.key.origin && { origin: operation.key.origin }),
      beforeEffect: function beforeEffect() {
        return operationResult(operation.beforeEffect());
      },
      async checkpoint(input) {
        const receipt = encodeContractCheckpoint(
          input,
          function invalid(error) {
            diagnostic({ report: "checkpoint", error });
          },
        );
        await operationResult(operation.checkpoint(receipt.kind, receipt));
      },
      progress({ text }) {
        operation.progress({
          phase: "running",
          code: isProgressCode(text) ? text : "working",
        });
      },
      wait({ until }) {
        return operationResult(operation.wait?.(until) ?? until);
      },
    },
  };
}

/** A prompt scalar is lent to exactly the next effect fence, never cached
 * across preparation, selection effects, calls, or endpoint generations. */
export function hostedPromptCall(
  call: Call,
  operation?: OperationContext,
): Call {
  if (!call.operation || !operation) return call;
  const original = call.operation;
  let snapshot: ContentSession | undefined;
  return {
    ...call,
    operation: {
      ...original,
      async checkpoint(input) {
        if (input.kind === "prompt-preflight") {
          snapshot = undefined;
          const { data } = decodeContractCheckpoint(input);
          const fact = data as SessionFact;
          if (
            !fact || typeof fact.id !== "string" ||
            fact.workspace?.kind !== "directory" ||
            typeof fact.workspace.path !== "string" ||
            typeof fact.title !== "string" ||
            !Number.isFinite(fact.created) || !Number.isFinite(fact.updated) ||
            fact.revert !== undefined && (
                !fact.revert || typeof fact.revert.boundaryID !== "string" ||
                !Array.isArray(fact.revert.messageIDs) ||
                !fact.revert.messageIDs.every((id) => typeof id === "string") ||
                !Array.isArray(fact.revert.files)
              )
          ) throw new TypeError("Invalid prompt preflight snapshot");
          snapshot = sessionWithRevert(fact);
          return;
        }
        await original.checkpoint(input);
      },
      async beforeEffect() {
        const current = snapshot;
        snapshot = undefined;
        await original.beforeEffect();
        await operationResult(
          operation.beforePrompt?.(current) ?? Promise.resolve(),
        );
      },
      progress(input) {
        const timing = parseHandoffTiming(input.text);
        if (timing) operation.handoffTiming?.(timing.stage, timing.ms);
        else original.progress(input);
      },
    },
  };
}

/** Only bounded, content-free adapter timing fields become diagnostics. */
export function parseHandoffTiming(text: string): {
  stage: "preflightMs" | "selectionMs" | "provenanceMs" | "postMs";
  ms: number;
} | undefined {
  if (!text.startsWith("prompt-handoff:")) return;
  const match =
    /^prompt-handoff:(preflightMs|selectionMs|provenanceMs|postMs):(\d+(?:\.\d+)?)$/
      .exec(text);
  if (!match) return;
  const ms = Number(match[2]);
  if (!Number.isFinite(ms)) return;
  return {
    stage: match[1] as
      | "preflightMs"
      | "selectionMs"
      | "provenanceMs"
      | "postMs",
    ms,
  };
}

async function contractResult<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    throw hostedFailure(error);
  }
}

async function transcriptResult<T>(result: Promise<T>): Promise<T> {
  try {
    return await contractResult(result);
  } catch (error) {
    if (
      error instanceof OperationFailure &&
      (error.code === "cursor-stale" || error.code === "capture-stale" ||
        error.code === "unsupported" || error.code === "params")
    ) {
      throw new HarnessError(error.code, error.facts?.reason ?? error.message);
    }
    throw error;
  }
}

function contentSession(fact: SessionFact): ContentSession {
  const m = sessionFactToMetadata(fact);
  return omitUndefined({
    id: m.id,
    directory: m.directory,
    projectID: m.projectID,
    title: m.title,
    parentID: m.parentID,
    archived: m.archived,
    time: { created: m.timeCreated, updated: m.timeUpdated },
    selection: fact.selection && {
      agent: fact.selection.agent,
      model: fact.selection.model && {
        model: fact.selection.model.model,
        provider: fact.selection.model.provider ?? "",
      },
      variant: fact.selection.variant,
    },
  });
}

function sessionWithRevert(fact: SessionFact): ContentSession {
  const { revert, revertCommitted } = fact;
  return omitUndefined({
    ...contentSession(fact),
    revert: revert?.boundaryID !== undefined
      ? {
        boundaryID: revert.boundaryID,
        sourceOrder: revert.sourceOrder,
        messageIDs: [...revert.messageIDs],
        files: revert.files,
        prompt: revert.prompt && optionalHistoryEntry(revert.prompt),
      }
      : undefined,
    revertCommitted,
  });
}

function awaitWithSignal<T>(
  task: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return task;
  if (signal.aborted) return Promise.reject(signal.reason);
  const active = signal;
  return new Promise<T>(function raceCaller(resolve, reject) {
    function aborted() {
      reject(active.reason);
    }
    active.addEventListener("abort", aborted, { once: true });
    task.then(
      function settled(value) {
        active.removeEventListener("abort", aborted);
        resolve(value);
      },
      function failed(error) {
        active.removeEventListener("abort", aborted);
        reject(error);
      },
    );
  });
}

function capabilitiesCacheKey(
  names: ReadonlySet<string>,
  delivery: PromptDeliveryFact | undefined,
): string {
  const deliverySnapshot = delivery && names.has("prompt.delivery")
    ? promptDelivery(delivery)
    : null;
  return JSON.stringify([[...names], deliverySnapshot]);
}

function pageSession(fact: SessionFact): ContentSession {
  return omitUndefined({
    ...sessionWithRevert(fact),
    error: fact.error,
    errorState: fact.failure,
    notices: fact.notices && [...fact.notices],
  });
}

function promptInput(input: PromptInput): PromptSendInput {
  return omitUndefined({
    id: input.sessionID as SessionID,
    correlation: submissionCorrelation(input.messageID),
    parts: input.parts.map(promptPartInput),
    mode: input.mode,
    delivery: input.delivery,
    selection: {
      agent: input.agent,
      model: input.model,
      variant: input.variant,
    },
    selectionEdits: input.selectionEdits,
  });
}

function promptResult(
  receipt: ContractReceipt | ContractBlocked,
): PromptReceipt | PromptBlocked {
  const { correlation } = receipt;
  const state: string = receipt.state;
  if (state === "blocked" && "blocker" in receipt) {
    const blocker: string = receipt.blocker;
    if (blocker === "native-busy" || blocker === "selection-needs-idle") {
      return { messageID: correlation, state, blocker };
    }
    throw new OperationFailure("rejected", "prompt.blocked", undefined, {
      reason: "The adapter did not accept this prompt.",
    });
  }
  if (state === "accepted" || state === "queued" || state === "started") {
    return {
      state,
      messageID: "message" in receipt && receipt.message || correlation,
    };
  }
  throw new OperationFailure("unknown", "prompt.outcome-unknown", undefined);
}

function modelCatalog(
  {
    items,
    defaults,
    defaultState,
    defaultVariant,
    providers: groups,
    provenance,
  }: SessionModelsResult,
): ModelCatalog {
  const providers = new Map<string, ModelCatalog["providers"][number]>();
  for (const group of groups ?? []) {
    providers.set(group.id, { ...group, models: [] });
  }
  for (const fact of items) {
    const provider = fact.ref.provider ?? "";
    let group = providers.get(provider);
    if (!group) {
      group = { id: provider, name: fact.providerName ?? provider, models: [] };
      providers.set(provider, group);
    }
    const status: string | undefined = fact.status;
    group.models.push(omitUndefined({
      id: fact.ref.model,
      name: fact.name ?? fact.ref.model,
      status: status === "alpha" || status === "beta" || status === "deprecated"
        ? status
        : "active",
      variants: fact.variants ?? [],
      free: fact.free ?? null,
      contextLimit: fact.contextLimit,
      releaseDate: fact.releaseDate,
      cost: fact.cost,
      costs: fact.costs,
      provenance: fact.provenance,
    }));
  }
  const model = defaults?.find(function genericDefault(item) {
    return item.purpose === undefined;
  })?.model;
  return omitUndefined({
    providers: [...providers.values()],
    defaultState: defaultState === "configured"
      ? "configured"
      : defaultState === "applied"
      ? "applied"
      : defaultState === "unknown"
      ? "unknown"
      : model
      ? "applied"
      : "unknown",
    defaultVariant,
    default: model && { provider: model.provider ?? "", model: model.model },
    provenance,
  });
}

function bindLiveDelivery(
  publication: TranscriptIngress,
  sink: HarnessSink,
): void {
  publication.bind(sink.content);
}

function markNonDigestSessionUnavailable(
  index: NonNullable<HarnessSink["index"]>,
  id: string,
): void {
  const entry = index.snapshotEntry(id);
  if (!entry || entry.deleted) return;
  const { digest } = entry;
  if (
    digest.state !== "digesting" || digest.revision !== 0 || digest.total ||
    Object.keys(digest.turns).length
  ) return;
  index.applyDigest({
    id,
    revision: 1,
    summary: { state: "unavailable", revision: 1 },
    turns: { upsert: {}, remove: [] },
    deleted: null,
  });
}

/** The same admission boundary serves reports, list reads and keyed hydration. */
function nonDigestSessionSink(target: HarnessSink): HarnessSink {
  if (!target.index) return target;
  const index = target.index;
  const admission: Pick<HarnessSink, "indexUpsert" | "indexReset"> = {
    indexUpsert(entry) {
      index.publicationPacket(function admit() {
        target.indexUpsert(entry);
        markNonDigestSessionUnavailable(index, entry.id);
      });
    },
    indexReset(entries) {
      index.publicationPacket(function admit() {
        target.indexReset(entries);
        for (const entry of entries) {
          markNonDigestSessionUnavailable(index, entry.id);
        }
      });
    },
  };
  // Keep the rest of the sink live, including its retained-session accessor.
  return Object.create(target, Object.getOwnPropertyDescriptors(admission));
}

function sessionAgent(item: ProviderModelsResult["agents"]["items"][number]) {
  return omitUndefined({
    id: item.id,
    name: item.name ?? item.id,
    description: item.description,
    color: catalogAgentColor(item.color),
    variant: item.variant,
    model: item.model &&
      { provider: item.model.provider ?? "", model: item.model.model },
  });
}

function primaryAgent(item: ProviderModelsResult["agents"]["items"][number]) {
  return item.primary !== false;
}

function mentionAgent(item: ProviderModelsResult["agents"]["items"][number]) {
  return item.mention !== false;
}

function providerModels(result: ProviderModelsResult) {
  return {
    agents: result.agents.items.map(sessionAgent),
    catalog: modelCatalog(result.models),
  };
}

export type ManagedReaderStatusAction =
  | { kind: "connect"; beginHistory: boolean; replace: boolean }
  | { kind: "disconnect"; rememberReplace: boolean }
  | { kind: "noop" };

/** Decide how a managed reader responds to an adapter status transition. */
export function decideManagedReaderStatusAction(input: {
  state: string | undefined;
  digestConnected: boolean;
  readerSetupChanged: boolean;
  replaceDigestSetup: boolean;
  managedReaderEnabled: boolean;
  canObserveInitialComplete: boolean;
}): ManagedReaderStatusAction {
  const replace = input.readerSetupChanged || input.replaceDigestSetup;
  if (input.state === "connected") {
    const beginHistory = (!input.digestConnected || replace) &&
      input.managedReaderEnabled && input.canObserveInitialComplete;
    return { kind: "connect", beginHistory, replace };
  }
  if (input.state === "reconnecting") {
    return { kind: "disconnect", rememberReplace: replace };
  }
  if (input.readerSetupChanged) {
    return { kind: "connect", beginHistory: false, replace: true };
  }
  return { kind: "noop" };
}

/** Gate bootstrapComplete behind a managed reader's initial terminal scan. */
export function createReaderHistoryGate(ports: {
  historyStarted(): void;
  bootstrapComplete(): void;
}) {
  let pending = false;
  let bootstrapped = false;
  let unsubscribe: (() => void) | undefined;

  function reset(): void {
    pending = false;
    bootstrapped = false;
    unsubscribe?.();
    unsubscribe = undefined;
  }

  return {
    begin(observe: (listener: () => void) => () => void): void {
      reset();
      pending = true;
      ports.historyStarted();
      let completed = false;
      const stop = observe(function readerInitialComplete() {
        if (!pending) return;
        completed = true;
        pending = false;
        unsubscribe?.();
        unsubscribe = undefined;
        if (bootstrapped) {
          bootstrapped = false;
          ports.bootstrapComplete();
        }
      });
      if (completed) stop();
      else unsubscribe = stop;
    },
    bootstrapped(): void {
      if (pending) bootstrapped = true;
      else ports.bootstrapComplete();
    },
    reset,
  };
}

export interface HostDemandState {
  viewerSubscriptions: ReadonlyMap<string, number>;
  retainedHolds: ReadonlySet<string>;
  childHolds: ReadonlySet<string>;
  archiveHolds: ReadonlySet<string>;
  captures: ReadonlyMap<string, unknown>;
  nativeHolds: ReadonlyMap<
    string,
    { status: "holding" | "held" | "releasing" }
  >;
}

export interface HostDemandSyncPlan {
  publicationSubscriptions: { id: string; count: number }[];
  holdIDs: string[];
  releaseIDs: string[];
}

/** Single authoritative predicate for whether a session requires an active
 * native sessions.live.hold lease. */
export function desiredLiveDemandFor(
  id: string,
  state: HostDemandState,
): boolean {
  const status = state.nativeHolds.get(id)?.status ?? "released";
  return (state.viewerSubscriptions.get(id) ?? 0) > 0 ||
    state.retainedHolds.has(id) ||
    state.childHolds.has(id) ||
    state.archiveHolds.has(id) ||
    (status !== "released" && state.captures.has(id));
}

/** Compute synchronized publication subscriptions (active viewers and
 * prompt-armed leases only) plus unheld/releasable native live-demand IDs. */
export function planHostDemandSync(
  state: HostDemandState,
): HostDemandSyncPlan {
  const publicationSubscriptions: { id: string; count: number }[] = [];
  for (const [id, count] of state.viewerSubscriptions) {
    if (count > 0) publicationSubscriptions.push({ id, count });
  }
  const candidates = new Set<string>([
    ...state.viewerSubscriptions.keys(),
    ...state.retainedHolds,
    ...state.childHolds,
    ...state.archiveHolds,
    ...state.captures.keys(),
    ...state.nativeHolds.keys(),
  ]);
  const holdIDs: string[] = [];
  const releaseIDs: string[] = [];
  for (const id of candidates) {
    const want = desiredLiveDemandFor(id, state);
    const status = state.nativeHolds.get(id)?.status ?? "released";
    if (want && status !== "held" && status !== "holding") {
      holdIDs.push(id);
    } else if (!want && status !== "released" && status !== "releasing") {
      releaseIDs.push(id);
    }
  }
  return { publicationSubscriptions, holdIDs, releaseIDs };
}

/** Present one contract instance to the current harness consumer. */
export function hostContractAdapter(
  options: ContractHostOptions,
): Harness & {
  placeChanged(): Promise<void>;
  observeDurableRemoval(id: string): void;
  activeSessions?(signal: AbortSignal): Promise<number>;
} {
  const { environment, settings, registration, publication, bridgeDeps } =
    options;
  const acceptedSessionCodes = new Set(registration.sessionCodes.accept);
  function acceptsSession(id: string): boolean {
    return isSessionID(id) &&
      acceptedSessionCodes.has(id.slice(0, id.indexOf("-")));
  }
  let generation = crypto.randomUUID(), epoch = 0, runtimeVersion = "unknown";
  let life = new AbortController();
  let currentToolHost = createToolHost(life.signal);
  let bridge: ReportBridge | undefined;
  let bridgeSink: HarnessSink | undefined;
  let readsView: ReportedReads | undefined;
  let started = false;
  let legacyRetirement: Promise<void> | undefined;
  let digestConnected = false, replaceDigestSetup = false;
  let reader: ReaderGenerations | undefined;
  let sink = options.sink;
  let placed: EnvironmentView | undefined;
  let synchronizing = Promise.resolve();
  let startRequested = false;
  let stopping: Promise<void> | undefined;
  let declaration: ReadonlySet<string> | undefined;
  let cached:
    | { key: string; capabilities: Harness["capabilities"] }
    | undefined;
  const requestPulls = new Map<string, Promise<void>>();
  const agentColors = new Map<SessionID, AgentColorDemand>();
  let catalogRevisions = new HostedRevisions();
  const providerListeners = new Set<() => void>();
  const catalogListeners = new Set<() => void>();
  const formListeners = new Set<() => void>();
  const readerHistory = createReaderHistoryGate({
    historyStarted: function historyStarted() {
      if (!life.signal.aborted) sink?.historyStarted?.();
    },
    bootstrapComplete: function bootstrapComplete() {
      if (!life.signal.aborted) sink?.bootstrapComplete();
    },
  });

  function observe(
    listeners: Set<() => void>,
    listener: () => void,
  ): () => void {
    listeners.add(listener);
    return function unsubscribe() {
      listeners.delete(listener);
    };
  }

  function notify(listeners: Set<() => void>, group: string): void {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        try {
          bridgeDeps.diagnostic({ report: group, error });
        } catch { /* A report must never throw. */ }
      }
    }
  }

  function startTranscriptEpoch(target: HarnessSink): void {
    // Flush the old tail in its own epoch, then drop the retired text owner.
    publication.ownerLost();
    publication.release();
    target.invalidate(publication.invalidate());
  }

  function activeReportBridge(): ReportBridge | undefined {
    return sink && !life.signal.aborted ? bridge : undefined;
  }

  const report: ReportPort = {
    open(value) {
      const target = sink;
      const current = activeReportBridge();
      if (!current || !target) {
        return { stream: "inactive" };
      }
      if (value.instanceRestarted) {
        try {
          startTranscriptEpoch(target);
        } catch (error) {
          try {
            bridgeDeps.diagnostic({ report: "native instance restart", error });
          } catch { /* A report must never throw. */ }
        }
      }
      const opened = current.open(value);
      try {
        if (options.startDigest) {
          digestConnected = false;
          readerHistory.reset();
          options.digest?.readerConnecting?.();
        }
      } catch (error) {
        try {
          bridgeDeps.diagnostic({ report: "reader connection", error });
        } catch { /* A report must never throw. */ }
      }
      return opened;
    },
    close(value) {
      activeReportBridge()?.close(value);
    },
    status(value) {
      const current = activeReportBridge();
      if (!current) return;
      const hadLiveHold = isDeclared("sessions.live.hold");
      if (value.capabilities !== undefined) {
        declaration = new Set(
          value.capabilities.map(function canonicalName(name) {
            return name.toLowerCase();
          }),
        );
      }
      if (value.runtimeVersion !== undefined) {
        runtimeVersion = value.runtimeVersion;
      }
      const managedReader = !reader && !!options.digest?.readerStatus;
      const readerAction = managedReader
        ? decideManagedReaderStatusAction({
          state: value.state,
          digestConnected,
          readerSetupChanged: !!value.readerSetupChanged,
          replaceDigestSetup,
          managedReaderEnabled: options.digest?.managedReader !== false,
          canObserveInitialComplete: !!options.digest
            ?.observeReaderInitialComplete,
        })
        : { kind: "noop" as const };
      if (readerAction.kind === "connect" && readerAction.beginHistory) {
        readerHistory.begin(
          options.digest!.observeReaderInitialComplete!.bind(options.digest),
        );
      }
      current.status(value);
      if (
        !hadLiveHold && isDeclared("sessions.live.hold") && started &&
        !life.signal.aborted
      ) {
        replaceRetainedHolds(sink?.retainedSessions);
        synchronizeAllLiveDemand();
      }
      if (managedReader) {
        if (readerAction.kind === "connect") {
          options.digest!.readerStatus!(
            true,
            readerAction.replace || undefined,
          );
          digestConnected = true;
          replaceDigestSetup = false;
        } else if (readerAction.kind === "disconnect") {
          digestConnected = false;
          replaceDigestSetup = readerAction.rememberReplace;
          readerHistory.reset();
          options.digest!.readerStatus!(false);
        }
      } else if (value.readerSetupChanged) replaceReader();
      if (value.state === "reconnecting") refreshAgentColors(false);
      if (value.state === "connected") resumeAgentColors();
      if (value.changed?.includes("catalogs.session.agents")) {
        refreshAgentColors();
      }
      if (
        value.changed?.includes("providers") && isDeclared("providers.list") &&
        !life.signal.aborted
      ) notify(providerListeners, "providers");
      if (
        value.changed?.includes("catalogs.directory") &&
        isDeclared("catalogs.directory.watch") && !life.signal.aborted
      ) notify(catalogListeners, "catalogs.directory");
    },
    sessions(value) {
      activeReportBridge()?.sessions(value);
    },
    transcript(value) {
      activeReportBridge()?.transcript(value);
    },
    requests(value) {
      activeReportBridge()?.requests(value);
    },
    requestsAtLocation(value) {
      activeReportBridge()?.requestsAtLocation?.(value);
    },
    projects(value) {
      activeReportBridge()?.projects(value);
    },
  };
  // Composition installs the existing instance namespace after constructing
  // the harness and before start. Do not hand the adapter the install hook.
  let storage: Context["storage"];
  let catalogSnapshots: Context["catalogSnapshots"];
  const adapter = options.adapter(report, {
    get storage() {
      return options.adapterStorage?.() ?? storage;
    },
    get catalogSnapshots() {
      return catalogSnapshots;
    },
  });

  function call(signal = life.signal, operation?: OperationContext): Call {
    return hostedCall(signal, operation, bridgeDeps.diagnostic);
  }

  function pullRequests(
    id: SessionID,
    kind: "permission" | "question" | "form",
    signal = life.signal,
  ): Promise<void> {
    if (signal.aborted) {
      return signal === life.signal
        ? Promise.resolve()
        : Promise.reject(signal.reason);
    }
    const key = `${kind}:${id}`;
    const pending = requestPulls.get(key);
    if (pending) return awaitWithSignal(pending, signal);
    const group = kind === "permission"
      ? "permissions"
      : kind === "question"
      ? "questions"
      : "forms";
    const port = adapter.capabilities?.[group];
    const owner = bridge;
    const sharedSignal = life.signal;
    if (
      !owner || !port?.list || sharedSignal.aborted ||
      !isDeclared(`${group}.list`)
    ) {
      return Promise.resolve();
    }
    const { token } = owner.markRequests({ session: id, kind });
    const task = contractResult(port.list({ id }, call(sharedSignal))).then(
      function apply({ items }) {
        if (!sharedSignal.aborted) {
          owner.applyPulledRequests({ session: id, token, items: [...items] });
        }
      },
    ).finally(function settle() {
      if (requestPulls.get(key) === task) requestPulls.delete(key);
    });
    void task.catch(function ignoreDetachedPull() {});
    requestPulls.set(key, task);
    return awaitWithSignal(task, signal);
  }

  function refreshRequests(ids: readonly SessionID[]): void {
    const signal = life.signal;
    void (async function refresh() {
      for (const id of new Set(ids)) {
        if (signal.aborted) break;
        try {
          await Promise.all([
            pullRequests(id, "permission", signal),
            pullRequests(id, "question", signal),
          ]);
        } catch (error) {
          if (!signal.aborted) {
            bridgeDeps.diagnostic({
              report: "requests-pull",
              session: id,
              error,
            });
          }
        }
      }
    })();
  }

  function replaceReader(): void {
    void reader?.replace().catch(readerFailure);
  }

  function readerFailure(error: unknown): void {
    bridgeDeps.diagnostic({ report: "reader", error });
  }

  function isReaderReplacementInterruption(error: unknown): boolean {
    return error instanceof StoppedError ||
      (error instanceof DOMException && error.name === "AbortError");
  }

  async function read<T>(
    member: string,
    input: unknown,
    context: Call,
    fallback: () => Promise<T>,
  ): Promise<T> {
    const request = { member, input };
    const pending = reader
      ? reader.read(request, context.signal)
      : options.digest?.readMember?.(request, context.signal);
    if (!pending) return await fallback();
    try {
      const result = await pending;
      if (result.served) return result.value as T;
    } catch (error) {
      if (
        context.signal.aborted || life.signal.aborted ||
        !isReaderReplacementInterruption(error)
      ) throw error;
    }
    return await fallback();
  }

  async function detach() {
    publication.ownerLost();
    life.abort();
    const pendingRetirement = legacyRetirement;
    readerHistory.reset();
    if (options.startDigest && digestConnected) {
      options.digest?.readerStatus?.(false);
      replaceDigestSetup = true;
      digestConnected = false;
    }
    requestPulls.clear();
    agentColors.clear();
    try {
      await bridge?.stopTranscript();
      childHolds.clear();
      publication.stop();
      publication.resetClock();
      const previous = reader;
      reader = undefined;
      await previous?.stop();
      if (started) {
        await contractResult(adapter.stop(
          { intent: "detach" },
          hostedCall(
            new AbortController().signal,
            undefined,
            bridgeDeps.diagnostic,
          ),
        ));
      }
    } finally {
      await pendingRetirement;
      started = false;
      nativeHolds.clear();
      placed = undefined;
      declaration = undefined;
      cached = undefined;
      epoch++;
    }
  }

  async function startDigest(signal: AbortSignal): Promise<void> {
    const start = options.startDigest;
    if (!start) return;
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    function abort() {
      cancelled.reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([start(), cancelled.promise]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  const captures = new Map<string, { count: number; retire: boolean }>();
  const viewerSubscriptions = new Map<string, number>();
  const retainedHolds = new Set<string>();
  const childHolds = new Set<string>();
  const archiveHolds = new Set<string>();
  const archiveCounts = new Map<string, number>();
  const nativeHolds = new Map<
    string,
    { status: "holding" | "held" | "releasing"; seq: number }
  >();
  let liveHoldSeq = 0;

  function demandState(): HostDemandState {
    return {
      viewerSubscriptions,
      retainedHolds,
      childHolds,
      archiveHolds,
      captures,
      nativeHolds,
    };
  }

  function desiredLiveDemand(id: string): boolean {
    return desiredLiveDemandFor(id, demandState());
  }

  function replaceRetainedHolds(ids: readonly string[] | undefined): void {
    retainedHolds.clear();
    for (const id of ids ?? []) {
      if (acceptsSession(id)) retainedHolds.add(id);
    }
  }

  function restoreViewerSubscriptions(): void {
    const { publicationSubscriptions } = planHostDemandSync(demandState());
    for (const { id, count } of publicationSubscriptions) {
      publication.subscriptions(id, count);
      changePageDemand(id, count);
    }
  }

  function synchronizeAllLiveDemand(): void {
    const { holdIDs, releaseIDs } = planHostDemandSync(demandState());
    for (const id of [...holdIDs, ...releaseIDs]) synchronizeLiveDemand(id);
  }

  function changeLiveDemand(id: string, held: boolean, owner: Set<string>) {
    if (held) owner.add(id);
    else owner.delete(id);
    synchronizeLiveDemand(id);
  }

  function synchronizeLiveDemand(id: string) {
    if (life.signal.aborted || !started) return;
    const want = desiredLiveDemand(id);
    const current = nativeHolds.get(id)?.status ?? "released";
    const live = adapter.capabilities?.["sessions.live"];
    const request = { ids: [id as SessionID] };
    const ownerEpoch = epoch;
    const signal = life.signal;
    if (want) {
      if (current === "held" || current === "holding") return;
      if (!isDeclared("sessions.live.hold") || !live?.hold) return;
      const seq = ++liveHoldSeq;
      nativeHolds.set(id, { status: "holding", seq });
      void live.hold(request, call(signal)).then(
        function holdSucceeded() {
          if (
            signal.aborted || ownerEpoch !== epoch ||
            nativeHolds.get(id)?.seq !== seq
          ) return;
          nativeHolds.set(id, { status: "held", seq });
          if (!desiredLiveDemand(id)) synchronizeLiveDemand(id);
        },
        function holdFailed(error) {
          if (
            signal.aborted || ownerEpoch !== epoch ||
            nativeHolds.get(id)?.seq !== seq
          ) return;
          nativeHolds.delete(id);
          bridgeDeps.diagnostic({ report: "subscriptions", error });
        },
      );
      return;
    }
    if (current === "released" || current === "releasing") return;
    if (!isDeclared("sessions.live.release") || !live?.release) {
      nativeHolds.delete(id);
      return;
    }
    const seq = ++liveHoldSeq;
    nativeHolds.set(id, { status: "releasing", seq });
    void live.release(request, call(signal)).then(
      function releaseSucceeded() {
        if (
          signal.aborted || ownerEpoch !== epoch ||
          nativeHolds.get(id)?.seq !== seq
        ) return;
        nativeHolds.delete(id);
        if (desiredLiveDemand(id)) synchronizeLiveDemand(id);
      },
      function releaseFailed(error) {
        if (
          signal.aborted || ownerEpoch !== epoch ||
          nativeHolds.get(id)?.seq !== seq
        ) return;
        nativeHolds.set(id, { status: "held", seq });
        bridgeDeps.diagnostic({ report: "subscriptions", error });
      },
    );
  }

  function borrowPage(id: string) {
    const lifetime = captures.get(id) ?? { count: 0, retire: false };
    captures.set(id, lifetime);
    lifetime.count++;
    return function releasePage() {
      if (--lifetime.count !== 0 || captures.get(id) !== lifetime) return;
      captures.delete(id);
      if (lifetime.retire) publication.resetClock(id);
      synchronizeLiveDemand(id);
    };
  }

  function changePageDemand(id: string, count: number) {
    if (!count) {
      bridge?.releaseViewer(id as SessionID);
      agentColors.delete(id as SessionID);
    } else bridge?.acquireViewer(id as SessionID);
    const lifetime = captures.get(id);
    if (lifetime) lifetime.retire = count === 0;
    else if (!count) publication.resetClock(id);
  }

  function retainArchiveWitness(id: string, messageIDs: readonly string[]) {
    life.signal.throwIfAborted();
    const start = generation;
    const replay = publication.replay;
    const epoch = replay.clock(id).epoch;
    const witness = replay.retainWitness(id, messageIDs);
    const releasePage = borrowPage(id);
    archiveCounts.set(id, (archiveCounts.get(id) ?? 0) + 1);
    changeLiveDemand(id, true, archiveHolds);
    let retained = true;
    function release() {
      if (!retained) return;
      retained = false;
      witness.signal.removeEventListener("abort", release);
      witness.release();
      const current = archiveCounts.get(id);
      if (current !== undefined) {
        const count = current - 1;
        if (count > 0) archiveCounts.set(id, count);
        else {
          archiveCounts.delete(id);
          changeLiveDemand(id, false, archiveHolds);
          if (!publication.subscribed(id)) changePageDemand(id, 0);
        }
      }
      releasePage();
    }
    witness.signal.addEventListener("abort", release, { once: true });
    return {
      signal: witness.signal,
      matches(
        snapshotEpoch: string,
        revisions: Readonly<Record<string, number>>,
      ) {
        return retained && generation === start && snapshotEpoch === start &&
          witness.matches(epoch, revisions);
      },
      release,
    };
  }

  interface AgentColorDemand {
    agents: Set<string>;
    colors?: Map<string, AgentColor>;
    pending?: Promise<void>;
  }

  function readAgentColors(id: SessionID, demand: AgentColorDemand): void {
    const catalog = adapter.capabilities?.["catalogs.session"]?.agents;
    if (
      !catalog || !isDeclared("catalogs.session.agents") ||
      demand.pending || life.signal.aborted
    ) return;
    const signal = life.signal;
    demand.pending = contractResult(
      Promise.resolve().then(function read() {
        signal.throwIfAborted();
        return catalog({ id }, call(signal));
      }),
    ).then(
      function colorsReady({ items }) {
        if (
          agentColors.get(id) !== demand || signal.aborted ||
          !publication.subscribed(id)
        ) {
          return;
        }
        demand.colors = new Map(
          Object.entries(reportedAgentColors(undefined, items)),
        );
        const visible = reportedAgentColors(demand.agents, items);
        if (Object.keys(visible).length) {
          publication.publish(id, { op: "agent.colors", colors: visible });
        }
      },
      function colorsUnavailable(error) {
        if (!signal.aborted) {
          bridgeDeps.diagnostic({
            report: "transcript.colors",
            session: id,
            error,
          });
        }
      },
    ).finally(function settled() {
      demand.pending = undefined;
    });
  }

  function refreshAgentColors(reload = true): void {
    for (const [id, { agents }] of agentColors) {
      const demand = { agents };
      agentColors.set(id, demand);
      if (reload) readAgentColors(id, demand);
    }
  }

  function resumeAgentColors(): void {
    for (const [id, demand] of agentColors) {
      if (!demand.colors) readAgentColors(id, demand);
    }
  }

  function agentColor(id: SessionID, agent: string): AgentColor | undefined {
    if (!publication.subscribed(id)) return;
    let demand = agentColors.get(id);
    if (!demand) agentColors.set(id, demand = { agents: new Set() });
    demand.agents.add(agent);
    if (!demand.colors) readAgentColors(id, demand);
    return demand.colors?.get(agent);
  }

  function decoratePageColors(page: MessagePage): (() => void) | undefined {
    const id = page.sessionID as SessionID;
    if (!publication.subscribed(id)) {
      // The adapter's directory catalog retains demand across a native reset.
      // A one-shot page may warm it without subscribing to live color updates.
      if (page.items.some((message) => "agent" in message && message.agent)) {
        readAgentColors(id, { agents: new Set() });
      }
      return;
    }
    const colors = new Map<string, AgentColor>();
    page.items = page.items.map(function decorate(message) {
      if (!("agent" in message) || !message.agent) return message;
      const color = agentColor(id, message.agent);
      if (!color) return message;
      colors.set(message.agent, color);
      return { ...message, agentColor: color };
    });
    if (!colors.size) return;
    return function publishColors() {
      publication.publish(id, {
        op: "agent.colors",
        colors: Object.fromEntries(colors),
      });
    };
  }

  function placeChanged(): Promise<void> {
    function currentPlace() {
      return typeof environment === "function" ? environment() : environment;
    }
    function samePlace(next: EnvironmentView | undefined) {
      return next?.id === placed?.id && next?.epoch === placed?.epoch;
    }
    // A queued placement change must not wait for a detached instance's
    // unfinished bootstrap before notifying it of cancellation.
    if (placed && !samePlace(currentPlace())) life.abort();
    const pending = synchronizing.then(async function synchronize() {
      const bound = sink;
      if (!bound) return;
      let next = currentPlace();
      if (samePlace(next) && (!next || !life.signal.aborted)) return;
      if (placed) {
        await detach();
        next = currentPlace();
      }
      if (!next || sink !== bound) {
        bound.connection("reconnecting");
        return;
      }
      life = new AbortController();
      currentToolHost = createToolHost(life.signal);
      catalogRevisions = new HostedRevisions();
      generation = crypto.randomUUID();
      epoch++;
      if (!bridge || bridgeSink !== bound) {
        bridgeSink = bound;
        readsView = undefined;
        bridge = createReportBridge({
          ...bridgeDeps,
          sink: bound,
          publication,
          declaredMembers: currentDeclaredMembers,
          startGeneration: function startGeneration() {
            return epoch;
          },
          async readSession(id, signal) {
            return (await contractResult(
              adapter.sessions.get({ id, purpose: "route" }, call(signal)),
            )).session;
          },
          async readRepair(id, messageID, signal) {
            const input = { id, messageID }, context = call(signal);
            const { message } = await read(
              "messages.get",
              input,
              context,
              async function readMessage() {
                if (adapter.messages.get) {
                  return await contractResult(
                    adapter.messages.get(input, context),
                  );
                }
                const { items } = await contractResult(
                  adapter.messages.list({ id }, context),
                );
                return {
                  message: items.find(function byMessage(item) {
                    return item.id === messageID;
                  }),
                };
              },
            );
            return message;
          },
          holdChild: function holdChild(id, held) {
            changeLiveDemand(id, held, childHolds);
          },
          refreshRequests,
          agentColor,
          readQuestions: function readQuestions(id, signal) {
            return pullRequests(id, "question", signal);
          },
          formsChanged: function formsChanged() {
            if (!life.signal.aborted) notify(formListeners, "forms");
          },
          readOutcomes: adapter.capabilities?.["sessions.live"]?.outcomes &&
            async function readOutcomes(input, { signal }) {
              if (!isDeclared("sessions.live.outcomes")) {
                return { items: [] };
              }
              const context = call(signal);
              const local = await contractResult(
                adapter.capabilities!["sessions.live"]!.outcomes!(
                  input,
                  context,
                ),
              );
              const known = new Map(local.items.map((item) => [item.id, item]));
              const ids = input.ids.filter((id) => !known.get(id)?.terminal);
              if (!ids.length) return local;
              const history = await read<SessionsLiveOutcomesResult>(
                "sessions.live.outcomes",
                { ids },
                context,
                function unsupported() {
                  return Promise.resolve({ items: [] });
                },
              );
              const requested = new Set(ids);
              for (const item of history.items) {
                if (item.terminal && requested.has(item.id)) {
                  known.set(item.id, item);
                }
              }
              return { items: [...known.values()] };
            },
          retainRemoval: options.digest?.observeRemoval?.bind(options.digest),
          observeMetadata: options.digest?.observeMetadata?.bind(
            options.digest,
          ),
          observeTranscript: options.digest?.observeTranscript?.bind(
            options.digest,
          ),
          observeAttention: options.digest?.attention?.bind(options.digest),
          observeProjectPopulation: options.digest?.observeProjectPopulation
            ?.bind(options.digest),
          readProjects: adapter.capabilities?.["projects.native"]?.list &&
            function readProjects(signal) {
              return contractResult(
                adapter.capabilities!["projects.native"]!.list!(
                  {},
                  call(signal),
                ),
              );
            },
          onBootstrapped: function onBootstrapped() {
            readerHistory.bootstrapped();
          },
        });
      }
      const input = { environment: next, settings };
      placed = next;
      const outcome = await registration.check?.(input, call());
      if (outcome && outcome.state !== "present") {
        const missing = outcome.state === "missing";
        report.status({
          state: missing ? "unavailable" : "reconnecting",
          problem: {
            outcome: missing ? "unavailable" : "unknown",
            code: missing ? "dependency-missing" : "dependency-check-unknown",
            text: outcome.text ??
              (missing ? "Not available here" : "Could not check dependencies"),
          },
        });
        return;
      }
      const startupSignal = life.signal;
      try {
        if (storage && options.adapterStorage) {
          await importInstanceRecords(
            storage,
            options.adapterStorage(),
            call(),
          );
        }
        await startDigest(life.signal);
        replaceRetainedHolds(bound.retainedSessions);
        restoreViewerSubscriptions();
        const terminalOnly = bound.retainedTerminalSessions?.(
          bound.retainedSessions ?? [],
        ) ?? [];
        const retainedSessions = (adapter.capabilities?.["sessions.live"]
            ?.retainedInventory
          ? [
            ...new Set([
              ...(bound.retainedSessions ?? []),
              ...viewerSubscriptions.keys(),
              ...inventoryReferences(bound.index),
              ...terminalOnly,
            ]),
          ]
          : isDeclared("sessions.live.hold")
          ? [
            ...new Set([
              ...viewerSubscriptions.keys(),
              ...inventoryReferences(bound.index),
              ...terminalOnly,
            ]),
          ]
          : [...viewerSubscriptions.keys()]).filter(
            acceptsSession,
          ) as SessionID[];
        if (
          options.startDigest && retainedSessions.length &&
          options.digest?.hydrate
        ) {
          await options.digest.hydrate(retainedSessions, life.signal, true, {
            turns: false,
          });
          life.signal.throwIfAborted();
        }
        await contractResult(adapter.start({
          ...input,
          ...(retainedSessions.length && { retainedSessions }),
        }, call()));
        // Startup includes installing the project seeds it reported.
        await bridge.projectsSettled();
        started = true;
        if (
          storage && options.adapterStorage &&
          !life.signal.aborted && !legacyRetirement
        ) {
          const legacyStorage = storage;
          const targetStorage = options.adapterStorage();
          const retirementSignal = life.signal;
          const retirement = retireLegacyInstanceRecords(
            legacyStorage,
            targetStorage,
            call(retirementSignal),
          ).then(() => undefined).catch((error) => {
            if (!retirementSignal.aborted && !isCancellation(error)) {
              bridgeDeps.diagnostic({
                report: "legacy-record-retirement",
                error,
              });
            }
          }).finally(() => {
            if (legacyRetirement === retirement) legacyRetirement = undefined;
          });
          legacyRetirement = retirement;
        }
      } catch (error) {
        const stopped = startupSignal.aborted &&
          error instanceof DOMException && error.name === "AbortError";
        await detach();
        throw stopped ? new StoppedError(error.message) : error;
      }
      const capability = adapter.capabilities?.["index.background"];
      if (registration.reader && capability && options.reader) {
        reader = new ReaderGenerations({
          ...options.reader,
          name: registration.reader,
          capability,
          diagnostic: readerFailure,
        });
        replaceReader();
      }
      replaceRetainedHolds(bound.retainedSessions);
      if (isDeclared("sessions.live.hold")) {
        const { holdIDs: ids, releaseIDs } = planHostDemandSync(demandState());
        const hold = adapter.capabilities?.["sessions.live"]?.hold;
        if (ids.length && hold) {
          const batchEpoch = epoch;
          const signal = life.signal;
          const seq = ++liveHoldSeq;
          for (const id of ids) nativeHolds.set(id, { status: "holding", seq });
          try {
            await hold({ ids: ids as SessionID[] }, call(signal));
          } catch (error) {
            if (!signal.aborted && batchEpoch === epoch) {
              for (const id of ids) {
                if (nativeHolds.get(id)?.seq === seq) nativeHolds.delete(id);
              }
            }
            throw error;
          }
          if (!signal.aborted && batchEpoch === epoch) {
            for (const id of ids) {
              if (nativeHolds.get(id)?.seq === seq) {
                nativeHolds.set(id, { status: "held", seq });
                if (!desiredLiveDemand(id)) synchronizeLiveDemand(id);
              }
            }
          }
        }
        for (const id of releaseIDs) synchronizeLiveDemand(id);
      }
      if (bound.index) {
        refreshRequests([
          ...(bound.retainedSessions ?? []),
          ...bound.index.snapshotEntries().map(function id(row) {
            return row.id;
          }),
        ] as SessionID[]);
      }
    });
    synchronizing = pending.catch(function retainQueue() {});
    return pending;
  }

  function createToolHost(signal: AbortSignal): HarnessToolHost {
    return {
      attach(input) {
        const native = adapter.capabilities?.["tools.host"];
        if (!native) throw new Error("Agent tool hosting is unavailable");
        signal.throwIfAborted();
        const handle = native.attach({
          ...input,
          call: (name, args, context, active) =>
            input.call(
              name,
              args,
              { ...context, sessionID: context.sessionID },
              AbortSignal.any([signal, active]),
            ),
        });
        let closed = false;
        function close(): void {
          if (closed) return;
          closed = true;
          signal.removeEventListener("abort", close);
          handle.close();
        }
        signal.addEventListener("abort", close, { once: true });
        return {
          update(next) {
            if (!closed) handle.update(next);
          },
          close,
        };
      },
    };
  }
  const core: HarnessCore = {
    get toolHost() {
      return !life.signal.aborted && adapter.capabilities?.["tools.host"]
        ? currentToolHost
        : undefined;
    },
    kind: registration.kind,
    supportsSettlement: registration.supportsSettlement === true,
    get version() {
      return runtimeVersion;
    },
    start(target = options.sink) {
      if (startRequested || stopping) {
        return Promise.reject(
          new HarnessError("started", "Harness is already started"),
        );
      }
      sink = target && !options.digest && !registration.reader
        ? nonDigestSessionSink(target)
        : target;
      if (target) {
        startRequested = true;
        bindLiveDelivery(publication, target);
      }
      return placeChanged();
    },
    stop() {
      if (stopping) return stopping;
      sink = undefined;
      life.abort();
      stopping = synchronizing.then(detach).finally(function releaseStart() {
        viewerSubscriptions.clear();
        retainedHolds.clear();
        childHolds.clear();
        archiveHolds.clear();
        archiveCounts.clear();
        bridge = undefined;
        bridgeSink = undefined;
        readsView = undefined;
        stopping = undefined;
        startRequested = false;
      });
      return stopping;
    },
    async hydrate(
      ids: readonly string[],
      signal = life.signal,
      hydrateOptions?: { priority?: HydratePriority },
    ) {
      const owned = ids.filter(acceptsSession);
      if (!owned.length) return;
      if (
        hydrateOptions?.priority !== "interactive" && options.digest?.hydrate
      ) {
        await options.digest.hydrate(owned, signal, false, { turns: false });
        signal.throwIfAborted();
        return;
      }
      const pending = new Set(owned), seen = new Set<string>();
      const start = generation;
      for (const id of pending) {
        signal.throwIfAborted();
        if (seen.has(id)) continue;
        seen.add(id);
        try {
          const { session } = await contractResult(adapter.sessions.get({
            id: id as SessionID,
            purpose: "hydrate",
          }, call(signal)));
          signal.throwIfAborted();
          if (start !== generation || session.id !== id) {
            throw new DOMException("Hydration superseded", "AbortError");
          }
          bridge?.ingestHydrated(session);
          if (
            sink?.index && bridge && session.activityAuthority === "current"
          ) {
            const pulls: Promise<void>[] = [];
            for (const kind of ["permission", "question", "form"] as const) {
              const group = kind === "permission"
                ? "permissions"
                : kind === "question"
                ? "questions"
                : "forms";
              if (
                bridge.capabilities.has(`${group}.feed`) ||
                !isDeclared(`${group}.list`)
              ) continue;
              for (
                const targetID of bridge.uncoveredRequestSessions(id, kind)
              ) {
                pulls.push(
                  pullRequests(targetID, kind, signal).catch((error) => {
                    signal.throwIfAborted();
                    bridgeDeps.diagnostic({
                      report: "requests-pull",
                      session: targetID,
                      error,
                    });
                  }),
                );
              }
            }
            if (pulls.length) {
              await Promise.all(pulls);
              signal.throwIfAborted();
              if (start !== generation) {
                throw new DOMException("Hydration superseded", "AbortError");
              }
            }
          }
          if (session.parentID && acceptsSession(session.parentID)) {
            pending.add(session.parentID);
          }
        } catch (error) {
          if (start !== generation) {
            throw new DOMException("Hydration superseded", "AbortError");
          }
          if (!isSessionNotFound(error)) throw error;
        }
      }
    },
    subscriptions(id, count) {
      if (count > 0) viewerSubscriptions.set(id, count);
      else viewerSubscriptions.delete(id);
      publication.subscriptions(id, count);
      changePageDemand(id, count);
      if (count <= 0 && sink) {
        if (
          acceptsSession(id) && (sink.retainedSessions ?? []).includes(id)
        ) retainedHolds.add(id);
        else retainedHolds.delete(id);
      }
      synchronizeLiveDemand(id);
      if (count > 0 && sink?.index) refreshRequests([id as SessionID]);
    },
    resumeTranscript(id, position) {
      return omitUndefined(publication.replay.since(id, position));
    },
    async identities(ids, signal) {
      const input: SessionIdentitiesInput = {
        ids: ids as readonly SessionID[],
      };
      const context = call(signal);
      const result = await read(
        "sessions.identities",
        input,
        context,
        function fallback() {
          return contractResult(adapter.sessions.identities(input, context));
        },
      );
      return result.items.map(sessionIdentity);
    },
    async getSession(id, signal, purpose) {
      const result = await contractResult(
        adapter.sessions.get(
          omitUndefined({ id: id as SessionID, purpose }),
          call(signal),
        ),
      );
      const fact = purpose === "send"
        ? result.session
        : bridge?.observeSessionRevert(
          result.session,
          publication.subscribed(id) ||
            !!bridge.hasTranscriptSnapshot(id as SessionID),
        ) ?? result.session;
      return pageSession(fact);
    },
    async listSessions({ directory, parentID, query, before, limit }, signal) {
      const admitted = generation;
      const context = call(signal);
      const input: SessionsListInput = omitUndefined({
        workspace: { kind: "directory", path: directory },
        parentID: parentID == null ? undefined : parentID as SessionID,
        rootsOnly: parentID === null ? true as const : undefined,
        query,
        cursor: before,
        limit,
      });
      const result = await contractResult(
        read("sessions.list", input, context, function listInAdapter() {
          return adapter.sessions.list(input, context);
        }),
      );
      if (admitted !== generation) {
        throw new HarnessError("unavailable", "Session list authority changed");
      }
      const items = parentID === null
        ? result.items.filter(function onlyRoots(item) {
          return item.parentID === undefined;
        })
        : result.items;
      return {
        items: omitUndefined(items.map(sessionFactToMetadata)),
        older: result.cursor ?? null,
        generation: result.sourceGeneration ?? admitted,
      };
    },
    async listChildren(id, signal) {
      try {
        const { items } = await contractResult(
          adapter.sessions.children({ id: id as SessionID }, call(signal)),
        );
        return items.map(pageSession);
      } catch (error) {
        throw publicReadFailure(error);
      }
    },
    listMessages: reportedPageRead({
      publication,
      bridge: function activeBridge() {
        return bridge;
      },
      session: function getSession(id, signal) {
        return core.getSession(id, signal);
      },
      presentSession: pageSession,
      read: function read(id, before, signal, foreground) {
        const priority = foreground === undefined
          ? undefined
          : foreground
          ? "foreground" as const
          : "background" as const;
        return transcriptResult(
          adapter.messages.list(
            omitUndefined({ id, before, priority }),
            call(signal),
          ),
        );
      },
      scalars: adapter.messages.scalars &&
        function scalars(input, signal) {
          const context = call(signal);
          return read("messages.scalars", input, context, function fallback() {
            return contractResult(adapter.messages.scalars!(input, context));
          });
        },
      borrow: borrowPage,
      colors: decoratePageColors,
      summaries: function summaries(id) {
        return sink?.index?.snapshotEntry(id)?.digest.turns ?? {};
      },
      diagnostic: bridgeDeps.diagnostic,
    }),
    get retainArchiveWitness() {
      return isDeclared("messages.snapshot.snapshot") &&
          isDeclared("sessions.live.hold") &&
          isDeclared("sessions.live.release")
        ? retainArchiveWitness
        : undefined;
    },
    get snapshotMessages() {
      const port = adapter.capabilities?.["messages.snapshot"];
      if (!port?.snapshot || !isDeclared("messages.snapshot.snapshot")) {
        return undefined;
      }
      return async function snapshotMessages(id, { before, scope }, signal) {
        const owned = signal
          ? AbortSignal.any([life.signal, signal])
          : life.signal;
        owned.throwIfAborted();
        const start = generation;
        const replay = publication.replay;
        const initial = replay.clock(id);
        const version = replay.version(id);
        const revisions = scope && replay.revisions(id, scope.messageIDs);
        const capture = scope ? undefined : replay.capture(id);
        const key = id as SessionID;
        try {
          const result: MessagesSnapshotResult = scope?.validate
            ? { items: [] }
            : await transcriptResult(port.snapshot!(
              omitUndefined({
                id: key,
                before,
                scope: scope &&
                  { messageIDs: scope.messageIDs, bodyOnly: scope.bodyOnly },
              }),
              call(owned),
            ));
          owned.throwIfAborted();
          const fact = result.page?.session ??
            (scope?.validate && port.metadata &&
                isDeclared("messages.snapshot.metadata")
              ? (await transcriptResult(
                port.metadata({ id: key }, call(owned)),
              ))
                .session
              : undefined);
          const session = fact
            ? pageSession(fact)
            : await core.getSession(id, owned);
          owned.throwIfAborted();
          const latest = replay.clock(id);
          const current = scope && replay.revisions(id, scope.messageIDs);
          const changed = scope?.messageIDs.some(
            function changedRevision(message) {
              return revisions?.[message] !== current?.[message];
            },
          );
          if (
            start !== generation || initial.epoch !== latest.epoch ||
            compareTranscriptVersion(version, replay.version(id)) !== 0 ||
            changed
          ) {
            throw new HarnessError(
              "capture-stale",
              "Transcript capture was replaced",
            );
          }
          const sealed = capture?.seal();
          const clock = {
            epoch: start,
            seq: sealed ? sealed.clock.seq : latest.seq,
          };
          const items = result.items.map(function message(fact) {
            return messageFactToMessage(key, fact);
          });
          const bare = scope?.validate || scope?.bodyOnly;
          const questions = bare ? undefined : new PageQuestionCut(
            result.items,
            function noObservation() {
              return undefined;
            },
            result.page?.questionSteps,
          );
          const catchup = sealed
            ? publication.pageCatchup(sealed.events, [])
            : [];
          const cut = sealed && questions
            ? foldCoveredCatchup(items, catchup, questions)
            : { items, prompt: pagePrompt(items) };
          const page: MessagePage = omitUndefined({
            ...buildMessagePage({
              session,
              items: cut.items,
              older: result.older,
              from: { epoch: start, seq: capture?.from.seq ?? initial.seq },
              clock,
              version,
              catchup,
              prompt: bare
                ? undefined
                : result.page
                ? activePagePrompt(result.page)
                : cut.prompt,
              questionTurns: questions?.turns(cut.items),
              turns: pageReplyRanges(result.page) ??
                (bare ? undefined : pageTurnBoundaries(cut.items)),
            }),
            revisions,
          });
          const entry = bare ? undefined : sink?.index?.snapshotEntry(id);
          return entry ? enrichPageTurns(page, entry.digest.turns) : page;
        } finally {
          capture?.release();
        }
      } satisfies NonNullable<HarnessCore["snapshotMessages"]>;
    },
    async createSession(
      { directory, title, parentID, correlation },
      operation,
    ) {
      const create = adapter.capabilities?.["sessions.create"];
      if (!create?.create || !isDeclared("sessions.create.create")) {
        throw new HarnessError(
          "unsupported",
          "Session creation is not offered",
        );
      }
      const key = operation?.key;
      const result = await contractResult(create.create(
        omitUndefined({
          workspace: { kind: "directory", path: directory },
          title,
          parentID: parentID as SessionID | undefined,
          idempotencyKey: correlation?.key ??
            (key
              ? JSON.stringify([key.clientID, key.key])
              : crypto.randomUUID()),
        }),
        call(undefined, operation),
      ));
      return contentSession(result.session);
    },
    get findTaskCreateMarker() {
      const create = adapter.capabilities?.["sessions.create"];
      if (
        create?.idempotency !== "witness" || !create.find ||
        !isDeclared("sessions.create.find")
      ) return undefined;
      return async function findTaskCreateMarker(
        directory: string,
        idempotencyKey: string,
        signal: AbortSignal,
      ) {
        const { session } = await contractResult(
          create!.find!({
            idempotencyKey,
            workspace: { kind: "directory", path: directory },
          }, call(signal)),
        );
        return session?.id;
      };
    },
  };

  function currentDeclaredMembers(): string[] {
    return declaredMembers(adapter.capabilities ?? {}, declaration);
  }

  function isDeclared(member: string): boolean {
    return currentDeclaredMembers().includes(member);
  }

  function legacyCapabilitiesFor(
    ports: AdapterCapabilities,
  ): Harness["capabilities"] {
    const names = new Set(declaredMembers(ports, declaration));
    const {
      prompt,
      permissions,
      "catalogs.session": catalog,
      "catalogs.directory": directories,
      "prompt.delivery": delivery,
      "revert.commit": commits,
      usage,
      forms,
      providers: providerPorts,
    } = ports;
    const key = capabilitiesCacheKey(names, delivery);
    if (cached?.key === key) return cached.capabilities;
    function declared(member: Parameters<Declare>[0]): boolean {
      return names.has(member);
    }
    const deliveryPolicy = delivery && declared("prompt.delivery")
      ? promptDelivery(delivery)
      : undefined;
    const providers = providerPorts &&
      hostedProviders(providerPorts, declared, {
        tools: options.externalTools,
        call,
        signal: function signal() {
          return life.signal;
        },
        result: contractResult,
        models: providerModels,
        observe: function observeProviders(listener) {
          return observe(providerListeners, listener);
        },
      });
    const catalogs = directories && hostedCatalogs(directories, declared, {
      call,
      signal: function signal() {
        return life.signal;
      },
      generation: function catalogGeneration() {
        return generation;
      },
      revisions: function revisions() {
        return catalogRevisions;
      },
      result: contractResult,
      models: modelCatalog,
      observe: function observeCatalogs(listener) {
        return observe(catalogListeners, listener);
      },
      failed: function failed(error) {
        bridgeDeps.diagnostic({ report: "catalogs.directory", error });
      },
    });
    const capabilities: Harness["capabilities"] = {
      ...(options.externalTools
        ? { externalTools: options.externalTools }
        : {}),
      ...(options.digest && {
        digests: {
          scope: options.digest.scope.bind(options.digest),
          release: options.digest.release.bind(options.digest),
        },
      }),
      ...(providers && { providers }),
      ...(catalogs && { catalogs }),
      ...(forms?.list && forms.reply && forms.cancel &&
        declared("forms.list") &&
        declared("forms.reply") && declared("forms.cancel") && {
        forms: {
          async list(input = {}, signal) {
            const id = input.sessionID as SessionID | undefined;
            const owner = bridge;
            const cut = owner?.formCut();
            const owned = signal
              ? AbortSignal.any([life.signal, signal])
              : life.signal;
            const { items } = await contractResult(forms.list!(
              omitUndefined({
                id,
                workspace: input.directory === undefined
                  ? undefined
                  : directoryWorkspace(input.directory),
              }),
              call(owned),
            ));
            owned.throwIfAborted();
            const rows = items.flatMap(function known(fact) {
              const row = formRequest(
                fact,
                id,
                id === undefined ? input.directory : undefined,
              );
              return row ? [row] : [];
            });
            return id === undefined && owner && cut !== undefined
              ? owner.mergeLocationForms(rows, cut, input.directory)
              : rows;
          },
          async reply(requestID, answer, operation) {
            await contractResult(
              forms.reply!({ requestID, answer }, call(undefined, operation)),
            );
          },
          async cancel(requestID, message, operation) {
            await contractResult(
              forms.cancel!(
                omitUndefined({ requestID, message }),
                call(undefined, operation),
              ),
            );
          },
          watch(listener) {
            return observe(formListeners, listener);
          },
        },
      }),
      ...(commits?.latest && declared("revert.commit.latest") && {
        revertCommit: {
          latest(id) {
            try {
              const { commit } = commits.latest!(
                { id: id as SessionID },
                call(),
              );
              return commit && { boundaryID: commit.boundaryID, at: commit.at };
            } catch (error) {
              throw hostedFailure(error);
            }
          },
        },
      }),
      ...(usage?.get && declared("usage.get") && {
        usage: {
          async getUsage(id, turnID, signal) {
            const owned = signal
              ? AbortSignal.any([life.signal, signal])
              : life.signal;
            const clock = publication.replay.clock(id);
            const version = publication.replay.version(id);
            const input: UsageReadInput = { id: id as SessionID, turnID };
            const context = call(owned);
            const result = await read(
              "usage.get",
              input,
              context,
              function fallback() {
                return contractResult(usage.get!(input, context));
              },
            );
            owned.throwIfAborted();
            return usageDetail(
              id as SessionID,
              turnID,
              result,
              clock,
              version,
            );
          },
        },
      }),
      ...additionalCapabilities(ports, declared, {
        withRemovalIntent(id, remove) {
          return acceptsSession(id) && options.digest?.withRemovalIntent
            ? options.digest.withRemovalIntent(id, remove)
            : remove();
        },
        call,
        read,
        result: contractResult,
        session: sessionWithRevert,
        listQuestions(id, signal) {
          return bridge?.listQuestions(id as SessionID, signal) ??
            Promise.resolve([]);
        },
      }),
      ...(prompt?.send && declared("prompt.send") && {
        ...(deliveryPolicy?.queue === "native" &&
          { promptDelivery: true as const }),
        prompt: {
          ...(deliveryPolicy && { delivery: deliveryPolicy }),
          ...(deliveryPolicy?.queue === "native" &&
            { fencedPreflight: true as const }),
          async prompt(input, operation) {
            return promptResult(
              await contractResult(
                prompt.send!(
                  promptInput(input),
                  deliveryPolicy?.queue === "native"
                    ? hostedPromptCall(call(undefined, operation), operation)
                    : call(
                      undefined,
                      operation?.beforePrompt
                        ? promptPost(operation)
                        : operation,
                    ),
                ),
              ),
            );
          },
          ...(prompt.findSubmission && declared("prompt.findSubmission") && {
            async findSubmission(
              id: string,
              correlation: string,
              signal: AbortSignal,
            ) {
              const value = await contractResult(
                prompt.findSubmission!(
                  { id: id as SessionID, correlation },
                  call(signal),
                ),
              );
              return submissionReceipt(value.receipt);
            },
          }),
          ...(prompt.checkSubmission && declared("prompt.checkSubmission") && {
            async checkSubmission(
              id: string,
              correlation: string,
              signal: AbortSignal,
            ) {
              return promptEvidence(
                await contractResult(
                  prompt.checkSubmission!(
                    { id: id as SessionID, correlation },
                    call(signal),
                  ),
                ),
              );
            },
          }),
          ...(prompt.withdraw && declared("prompt.withdraw") && {
            async withdraw(
              id: string,
              correlation: string,
              operation?: OperationContext,
            ) {
              return withdrawReceipt(
                await contractResult(
                  prompt.withdraw!(
                    { id: id as SessionID, correlation },
                    call(undefined, operation),
                  ),
                ),
              );
            },
          }),
          async abort(id, operation) {
            if (!prompt.abort || !isDeclared("prompt.abort")) {
              throw new HarnessError(
                "unsupported",
                "Interrupt is not offered",
              );
            }
            await contractResult(
              prompt.abort(
                { id: id as SessionID },
                call(undefined, operation),
              ),
            );
          },
        },
      }),
      ...(permissions?.list && permissions.reply &&
        declared("permissions.list") && declared("permissions.reply") && {
        permissions: {
          async listPermissions(id, signal) {
            await pullRequests(id as SessionID, "permission", signal);
            return (bridge?.requestViews(id) ?? []).flatMap(
              function permission(op) {
                return op.op === "permission.upsert"
                  ? [omitUndefined(op.request)]
                  : [];
              },
            );
          },
          ...(permissions.current && declared("permissions.current") && {
            async currentPermissions(id: string, signal?: AbortSignal) {
              signal?.throwIfAborted();
              const owner = bridge;
              if (
                !owner || life.signal.aborted ||
                !isDeclared("permissions.current")
              ) {
                throw new OperationFailure(
                  "unavailable",
                  "native.unavailable",
                  undefined,
                  { reason: "The native permission inventory is unavailable." },
                );
              }
              const session = id as SessionID;
              const owned = signal
                ? AbortSignal.any([life.signal, signal])
                : life.signal;
              const { token } = owner.markRequests({
                session,
                kind: "permission",
              });
              let items: readonly RequestFact[];
              try {
                ({ items } = await contractResult(
                  permissions.current!({ id: session }, call(owned)),
                ));
              } catch (error) {
                if (
                  !signal?.aborted && (life.signal.aborted || bridge !== owner)
                ) {
                  throw new OperationFailure(
                    "unavailable",
                    "native.unavailable",
                    error,
                    {
                      reason: "The native permission inventory is unavailable.",
                    },
                  );
                }
                throw error;
              }
              signal?.throwIfAborted();
              if (!bridge || bridge !== owner || life.signal.aborted) {
                throw new OperationFailure(
                  "unavailable",
                  "native.unavailable",
                  undefined,
                  { reason: "The native permission inventory is unavailable." },
                );
              }
              owner.applyPulledRequests({ session, token, items: [...items] });
              return permissionFactsToRequests(
                session,
                items,
                bridgeDeps.now(),
              );
            },
          }),
          async replyPermission(input, operation, verifySettlement) {
            const { requestID, optionId, message: note, sessionID } = input;
            await contractResult(
              permissions.reply!(
                omitUndefined({
                  requestID,
                  optionId,
                  note,
                  ownerSessionID: sessionID as SessionID,
                  ...(verifySettlement ? { verifySettlement: true } : {}),
                }),
                call(undefined, operation),
              ),
            );
          },
        },
      }),
      ...(catalog?.resources && declared("catalogs.session.resources") && {
        resources: {
          async listResources(id, signal) {
            const { items } = await contractResult(
              catalog.resources!({ id: id as SessionID }, call(signal)),
            );
            return items;
          },
        },
      }),
      ...(catalog?.models && declared("catalogs.session.models") && {
        models: {
          async listModels(id, signal) {
            return modelCatalog(
              await contractResult(
                catalog.models!({ id: id as SessionID }, call(signal)),
              ),
            );
          },
        },
      }),
      ...(catalog?.agents && declared("catalogs.session.agents") && {
        agents: {
          async listAgents(id, primary, signal) {
            const { items } = await contractResult(
              catalog.agents!({ id: id as SessionID }, call(signal)),
            );
            return items.filter(primary ? primaryAgent : mentionAgent).map(
              sessionAgent,
            );
          },
        },
      }),
    };
    cached = { key, capabilities };
    return capabilities;
  }

  function ensureRequestCoverage(
    session: string,
    kind: "permission" | "question",
    signal?: AbortSignal,
  ): Promise<void> {
    const owner = bridge;
    if (!owner) return Promise.resolve();
    const uncovered = owner.uncoveredRequestSessions(session, kind);
    if (!uncovered.length) return Promise.resolve();
    return Promise.all(
      uncovered.map(function pull(id) {
        return pullRequests(id, kind, signal);
      }),
    ).then(function done() {});
  }

  bindReportedReads(core, function activeReports() {
    if (!placed || !bridge) return undefined;
    readsView ??= Object.assign(Object.create(bridge), {
      ensureRequestCoverage,
    });
    return readsView;
  });
  return {
    core,
    placeChanged,
    observeDurableRemoval(id) {
      if (acceptsSession(id)) {
        activeReportBridge()?.observeDurableRemoval(id as SessionID);
      }
    },
    storage(records) {
      storage = legacyRecordStorage(records);
    },
    catalogSnapshots(snapshots) {
      catalogSnapshots = hostedCatalogSnapshots(snapshots);
    },
    get capabilities() {
      return legacyCapabilitiesFor(adapter.capabilities ?? {});
    },
    get activeSessions() {
      const activity = adapter.capabilities?.activity;
      if (!activity?.activeSessions || !isDeclared("activity.activeSessions")) {
        return undefined;
      }
      return async function activeSessions(signal: AbortSignal) {
        return (await contractResult(
          activity!.activeSessions!({}, call(signal)),
        )).count;
      };
    },
    get warmSelectedModels() {
      const models = adapter.capabilities?.["models.warm"];
      if (
        !models?.warm || !models.release || !isDeclared("models.warm.warm") ||
        !isDeclared("models.warm.release")
      ) return undefined;
      return function warmSelectedModels(id: string, directory: string) {
        const controller = new AbortController();
        const signal = AbortSignal.any([life.signal, controller.signal]);
        let leaseID: string | undefined;
        function reportWarmError(error: unknown) {
          bridgeDeps.diagnostic({ report: "models.warm", error });
        }
        function releaseWarm() {
          if (leaseID === undefined) return;
          const lease = leaseID;
          leaseID = undefined;
          void contractResult(
            models!.release!(
              { leaseID: lease },
              call(new AbortController().signal),
            ),
          ).catch(reportWarmError);
        }
        function warmReady(value: { leaseID: string }) {
          leaseID = value.leaseID;
          if (signal.aborted) releaseWarm();
        }
        function warmFailed(error: unknown) {
          if (!signal.aborted) reportWarmError(error);
        }
        signal.addEventListener("abort", releaseWarm, { once: true });
        void contractResult(
          models!.warm!({
            id: id as SessionID,
            workspace: directoryWorkspace(directory),
          }, call(signal)),
        ).then(warmReady, warmFailed);
        return function disposeWarm() {
          controller.abort();
        };
      };
    },
  };
}
