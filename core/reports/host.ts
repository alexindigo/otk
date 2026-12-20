// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Context,
  EnvironmentView,
  MessagesSnapshotResult,
  PromptBlocked as ContractBlocked,
  PromptReceipt as ContractReceipt,
  PromptSendInput,
  ProviderModelsResult,
  ReaderReadInput,
  Registration,
  ReportPort,
  SessionFact,
  SessionID,
  SessionIdentitiesInput,
  SessionIdentitiesResult,
  SessionModelsResult,
  SessionsListInput,
  SessionsLiveOutcomesResult,
  Settings,
  Storage,
  TranscriptReport,
  UsageReadInput,
} from "@otk/contract";
import {
  type DigestPort,
  type Harness,
  type HarnessCore,
  HarnessError,
  type HarnessSink,
  markSessionNotFound,
  type TranscriptIngress,
} from "@otk/harness";
import {
  type AgentColor,
  compareTranscriptVersion,
  type ContentSession,
  isProgressCode,
  isSessionID,
  type MessagePage,
  type ModelCatalog,
  type OperationContext,
  OperationFailure,
  type PromptBlocked,
  type PromptInput,
  promptPost,
  type PromptReceipt,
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
  sessionFactToMetadata,
} from "./bridge.ts";
import { encodeContractCheckpoint } from "./checkpoint.ts";
import {
  activePagePrompt,
  buildMessagePage,
  enrichPageTurns,
  pagePrompt,
  PageQuestionCut,
  pageReplyRanges,
  pageTurnBoundaries,
  reportedAgentColors,
} from "./message-page.ts";
import { reportedPageRead } from "./page-read.ts";
import {
  directoryWorkspace,
  historyEntry,
  omitUndefined,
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
import { bindReportedReads } from "./reads.ts";
import {
  HostedRevisions,
  sessionIdentity,
  usageDetail,
} from "./hosted-reads.ts";
import { formRequest } from "./hosted-forms.ts";
import { hostedProviders } from "./hosted-providers.ts";
import { hostedCatalogs } from "./hosted-catalogs.ts";
import { inventoryReferences } from "./reads.ts";
import { importInstanceRecords } from "./instance-storage.ts";
import { legacyRecordStorage } from "./legacy-record-storage.ts";

type HostedContextPorts = Pick<Context, "storage" | "catalogSnapshots">;

export interface ContractHostOptions {
  adapterStorage?(): Storage;
  externalTools?: Harness["capabilities"]["externalTools"];
  adapter(report: ReportPort, ports: HostedContextPorts): Adapter;
  registration:
    & Pick<Registration, "kind" | "check" | "reader">
    & Partial<Pick<Registration, "sessionCodes">>;
  environment: EnvironmentView | (() => EnvironmentView | undefined);
  settings: Settings;
  sink?: HarnessSink;
  publication: TranscriptIngress;
  /** The instance owns the worker lifetime across adapter placement. */
  startDigest?(): Promise<void>;
  /** OTK-only scheduler and projection leases, never passed to the adapter. */
  digest?:
    & Pick<DigestPort, "scope" | "release" | "hydrate">
    & {
      readMember?(
        input: ReaderReadInput,
        signal: AbortSignal,
      ): Promise<ReaderReadResult>;
      readerConnecting?(): void;
      readerStatus?(ready: boolean, replace?: boolean): void;
      observeRemoval?(
        id: string,
        metadata?: import("@otk/protocol").SessionMetadata,
      ): void;
      observeMetadata?(
        row: import("@otk/protocol").SessionMetadata,
        previous?: import("@otk/protocol").SessionMetadata,
      ): void;
      observeTranscript?(
        input: TranscriptReport,
        row?: import("@otk/protocol").SessionMetadata,
      ): void;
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
        return operation.beforeEffect();
      },
      async checkpoint(input) {
        const receipt = encodeContractCheckpoint(
          input,
          function invalid(error) {
            diagnostic({ report: "checkpoint", error });
          },
        );
        await operation.checkpoint(receipt.kind, receipt);
      },
      progress({ text }) {
        operation.progress({
          phase: "running",
          code: isProgressCode(text) ? text : "working",
        });
      },
      wait({ until }) {
        return operation.wait?.(until) ?? until;
      },
    },
  };
}

function wireFailure(error: unknown): unknown {
  if (
    typeof error !== "object" || error === null || !("outcome" in error) ||
    !("code" in error) || typeof error.code !== "string" ||
    !("text" in error) || typeof error.text !== "string"
  ) return error;
  const { outcome, code, text } = error;
  const facts =
    "facts" in error && typeof error.facts === "object" && error.facts !== null
      ? error.facts
      : undefined;
  const publicFacts = {
    reason: text,
    ...(facts && "recovery" in facts && typeof facts.recovery === "string" &&
      { recovery: facts.recovery }),
    ...(facts && "status" in facts && typeof facts.status === "number" &&
      { status: facts.status }),
  };
  if (
    outcome === "rejected" && code === "session" && facts &&
    "sessionAbsent" in facts && facts.sessionAbsent === true
  ) {
    return markSessionNotFound(new HarnessError("session", text, publicFacts));
  }
  const failure = new OperationFailure(
    outcome === "unavailable" || outcome === "rejected" ? outcome : "unknown",
    code,
    undefined,
    publicFacts,
    "diagnosticID" in error && typeof error.diagnosticID === "string"
      ? error.diagnosticID
      : undefined,
  );
  return outcome === "rejected" && facts &&
      "sessionAbsent" in facts && facts.sessionAbsent === true
    ? markSessionNotFound(failure)
    : failure;
}

async function contractResult<T>(result: Promise<T>): Promise<T> {
  try {
    return await result;
  } catch (error) {
    throw wireFailure(error);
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
  const { error, errorState } = sessionFactToMetadata(fact).attention;
  return omitUndefined({
    ...contentSession(fact),
    error,
    errorState,
    revert: revert?.boundaryID !== undefined
      ? {
        boundaryID: revert.boundaryID,
        messageIDs: [...revert.messageIDs],
        files: revert.files,
        prompt: revert.prompt && historyEntry(revert.prompt),
      }
      : undefined,
    revertCommitted,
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
    providers: groups,
    defaultState,
    defaultVariant,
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
    provenance,
    ...(model
      ? { default: { provider: model.provider ?? "", model: model.model } }
      : {}),
  });
}

function bindLiveDelivery(
  publication: TranscriptIngress,
  sink: HarnessSink,
): void {
  publication.bind(sink.content);
}

function sessionAgent(item: ProviderModelsResult["agents"]["items"][number]) {
  const color = item.color;
  return omitUndefined({
    id: item.id,
    name: item.name ?? item.id,
    description: item.description,
    color: color === "accent" || color === "secondary" || color?.startsWith("#")
      ? color as import("@otk/protocol").AgentColor
      : undefined,
    variant: item.variant,
    model: item.model &&
      { provider: item.model.provider ?? "", model: item.model.model },
  });
}

function providerModels(result: ProviderModelsResult) {
  return {
    agents: result.agents.items.map(sessionAgent),
    catalog: modelCatalog(result.models),
  };
}

/** Host an adapter alongside an existing harness in the same place. */
export function hostContractAdapterInPlace(
  place: Pick<Harness, "capabilities"> & {
    environmentView(instance: string): EnvironmentView | undefined;
  },
  instance: string,
  options: Omit<ContractHostOptions, "environment" | "externalTools">,
): ReturnType<typeof hostContractAdapter> {
  return hostContractAdapter({
    ...options,
    environment: function environment() {
      return place.environmentView(instance);
    },
    externalTools: place.capabilities.externalTools,
  });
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
  const acceptedSessionCodes = new Set(registration.sessionCodes?.accept);
  function acceptsSession(id: string): boolean {
    return isSessionID(id) &&
      acceptedSessionCodes.has(id.slice(0, id.indexOf("-")));
  }
  let generation = crypto.randomUUID(), epoch = 0, runtimeVersion = "unknown";
  let life = new AbortController();
  let bridge: ReportBridge | undefined;
  let started = false;
  let reader: ReaderGenerations | undefined;
  let installedReaderReady = false;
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
        if (options.startDigest) options.digest?.readerConnecting?.();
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
      current.status(value);
      if (value.readerSetupChanged) replaceReader();
      if (!reader && options.digest?.readerStatus) {
        if (value.readerSetupChanged) {
          options.digest.readerStatus(true, installedReaderReady);
          installedReaderReady = true;
        } else if (value.state === "reconnecting") {
          options.digest.readerStatus(false);
        }
      }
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
    kind: "permission" | "question",
    signal = life.signal,
  ): Promise<void> {
    const key = `${kind}:${id}`;
    const pending = requestPulls.get(key);
    if (pending) return pending;
    const group = kind === "permission" ? "permissions" : "questions";
    const port = adapter.capabilities?.[group];
    const owner = bridge;
    if (
      !owner || !port?.list || signal.aborted || !isDeclared(`${group}.list`)
    ) {
      return Promise.resolve();
    }
    const { token } = owner.markRequests({ session: id, kind });
    const task = contractResult(port.list({ id }, call(signal))).then(
      function apply({ items }) {
        if (!signal.aborted) {
          owner.applyPulledRequests({ session: id, token, items: [...items] });
        }
      },
    ).finally(function settle() {
      if (requestPulls.get(key) === task) requestPulls.delete(key);
    });
    requestPulls.set(key, task);
    return task;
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

  async function startDigest(
    signal: AbortSignal,
    retainedSessions: readonly SessionID[],
  ): Promise<void> {
    const start = options.startDigest;
    if (!start) return;
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    function abort(): void {
      cancelled.reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
    try {
      await Promise.race([start(), cancelled.promise]);
      signal.throwIfAborted();
      const retained = retainedSessions.filter(acceptsSession);
      const digest = options.digest;
      if (retained.length && digest?.hydrate) {
        // Replay last-good metadata without acquiring new native inventory.
        await Promise.race([
          digest.hydrate(retained, signal, true),
          cancelled.promise,
        ]);
        signal.throwIfAborted();
      }
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  async function read<T>(
    member: string,
    input: unknown,
    context: Call,
    fallback: () => Promise<T>,
  ): Promise<T> {
    const { signal } = context;
    signal.throwIfAborted();
    const request = { member, input };
    const pending = reader
      ? reader.read(request, signal)
      : options.digest?.readMember?.(request, signal);
    if (!pending) return await fallback();
    const result = await pending;
    signal.throwIfAborted();
    return result.served ? result.value as T : await fallback();
  }

  async function detach() {
    publication.ownerLost();
    life.abort();
    options.digest?.readerStatus?.(false);
    requestPulls.clear();
    agentColors.clear();
    try {
      await bridge?.stopTranscript();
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
      started = false;
      nativeHolds.clear();
      placed = undefined;
      declaration = undefined;
      cached = undefined;
      epoch++;
    }
  }

  const captures = new Map<string, { count: number; retire: boolean }>();
  const directHolds = new Set<string>(), childHolds = new Set<string>();
  const archiveHolds = new Set<string>();
  const archiveCounts = new Map<string, number>();
  const nativeHolds = new Set<string>();

  function changeLiveDemand(id: string, held: boolean, owner: Set<string>) {
    if (held) owner.add(id);
    else owner.delete(id);
    synchronizeLiveDemand(id);
  }

  function synchronizeLiveDemand(id: string) {
    const after = directHolds.has(id) || childHolds.has(id) ||
      archiveHolds.has(id) || (nativeHolds.has(id) && captures.has(id));
    if (nativeHolds.has(id) === after || life.signal.aborted) return;
    const live = adapter.capabilities?.["sessions.live"];
    const request = { ids: [id as SessionID] };
    if (after && isDeclared("sessions.live.hold") && live?.hold) {
      nativeHolds.add(id);
    } else if (!after) nativeHolds.delete(id);
    const result = after
      ? isDeclared("sessions.live.hold")
        ? live?.hold?.(request, call())
        : undefined
      : isDeclared("sessions.live.release")
      ? live?.release?.(request, call())
      : undefined;
    void result?.catch(function subscriptionFailed(error) {
      bridgeDeps.diagnostic({ report: "subscriptions", error });
    });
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
    const start = generation;
    const startSignal = life.signal;
    startSignal.throwIfAborted();
    const replay = publication.replay;
    const epoch = replay.clock(id).epoch;
    const witness = replay.retainWitness(id, messageIDs);
    const releasePage = borrowPage(id);
    archiveCounts.set(id, (archiveCounts.get(id) ?? 0) + 1);
    changeLiveDemand(id, true, archiveHolds);
    const signal = AbortSignal.any([startSignal, witness.signal]);
    let retained = true;
    function release() {
      if (!retained) return;
      retained = false;
      signal.removeEventListener("abort", release);
      witness.release();
      const count = archiveCounts.get(id)! - 1;
      if (count) archiveCounts.set(id, count);
      else {
        archiveCounts.delete(id);
        changeLiveDemand(id, false, archiveHolds);
        if (!publication.subscribed(id)) changePageDemand(id, 0);
      }
      releasePage();
    }
    signal.addEventListener("abort", release, { once: true });
    if (signal.aborted) release();
    return {
      signal,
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
            session: id as SessionID,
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
    const pending = synchronizing.then(async function synchronize() {
      const bound = sink;
      if (!bound) return;
      const next = typeof environment === "function"
        ? environment()
        : environment;
      if (next?.id === placed?.id && next?.epoch === placed?.epoch) return;
      if (placed) await detach();
      if (!next || sink !== bound) {
        bound.connection("reconnecting");
        return;
      }
      life = new AbortController();
      catalogRevisions = new HostedRevisions();
      generation = crypto.randomUUID();
      epoch++;
      bridge ??= createReportBridge({
        ...bridgeDeps,
        sink: bound,
        publication,
        declaredMembers: currentDeclaredMembers,
        startGeneration: function startGeneration() {
          return epoch;
        },
        async readSession(id, signal) {
          return (await contractResult(
            adapter.sessions.get({ id }, call(signal)),
          )).session;
        },
        async readRepair(id, messageID, signal) {
          if (adapter.messages.get) {
            return (await contractResult(
              adapter.messages.get({ id, messageID }, call(signal)),
            )).message;
          }
          const { items } = await contractResult(
            adapter.messages.list({ id }, call(signal)),
          );
          return items.find(function byMessage(item) {
            return item.id === messageID;
          });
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
        retainRemoval: options.digest?.observeRemoval?.bind(options.digest),
        observeMetadata: options.startDigest
          ? options.digest?.observeMetadata?.bind(options.digest)
          : undefined,
        observeTranscript: options.startDigest
          ? options.digest?.observeTranscript?.bind(options.digest)
          : undefined,
        observeAttention: options.startDigest
          ? options.digest?.attention?.bind(options.digest)
          : undefined,
        observeProjectPopulation: options.startDigest
          ? options.digest?.observeProjectPopulation?.bind(options.digest)
          : undefined,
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
        readProjects: adapter.capabilities?.["projects.native"]?.list &&
          function readProjects(signal) {
            return contractResult(
              adapter.capabilities!["projects.native"]!.list!({}, call(signal)),
            );
          },
      });
      const terminalOnly = new Set(bound.retainedTerminalSessions);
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
      const retainedSessions = isDeclared("sessions.live.hold")
        ? [
          ...new Set([
            ...inventoryReferences(bound.index),
            ...(bound.retainedTerminalSessions ?? []) as readonly SessionID[],
          ]),
        ]
        : [];
      try {
        if (storage && options.adapterStorage) {
          await importInstanceRecords(
            storage,
            options.adapterStorage(),
            call(),
          );
        }
        // A start owns a new transcript epoch. Publish it before the adapter
        // can synchronously report its first snapshot or bootstrap completion.
        startTranscriptEpoch(bound);
        if (options.startDigest) {
          await startDigest(life.signal, retainedSessions);
        }
        await contractResult(adapter.start(
          retainedSessions.length ? { ...input, retainedSessions } : input,
          call(),
        ));
        started = true;
      } catch (error) {
        await detach();
        throw error;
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
      if (isDeclared("sessions.live.hold")) {
        for (const id of bound.retainedSessions ?? []) {
          if (!terminalOnly.has(id)) directHolds.add(id);
        }
        const ids = [...new Set([...directHolds, ...childHolds])].filter(
          function notHeld(id) {
            return !nativeHolds.has(id);
          },
        );
        for (const id of ids) nativeHolds.add(id);
        await adapter.capabilities?.["sessions.live"]?.hold?.({
          ids: ids as SessionID[],
        }, call());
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

  const core: HarnessCore = {
    kind: registration.kind,
    get version() {
      return runtimeVersion;
    },
    start(target = options.sink) {
      if (startRequested || stopping) {
        return Promise.reject(
          new HarnessError("started", "Harness is already started"),
        );
      }
      sink = target;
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
        bridge = undefined;
        stopping = undefined;
        startRequested = false;
      });
      return stopping;
    },
    ...(options.digest?.hydrate && {
      hydrate(ids: readonly string[], signal?: AbortSignal) {
        return options.digest!.hydrate!(ids, signal ?? life.signal);
      },
    }),
    subscriptions(id, count) {
      publication.subscriptions(id, count);
      changePageDemand(id, count);
      changeLiveDemand(id, count > 0, directHolds);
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
      const result = await read<SessionIdentitiesResult>(
        "sessions.identities",
        input,
        context,
        function fallback() {
          return contractResult(adapter.sessions.identities(input, context));
        },
      );
      context.signal.throwIfAborted();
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
      return sessionWithRevert(fact);
    },
    async listSessions({ directory, parentID, query, before, limit }, signal) {
      const admitted = generation;
      const context = call(signal);
      const input: SessionsListInput = omitUndefined({
        workspace: { kind: "directory", path: directory },
        parentID: parentID == null ? undefined : parentID as SessionID,
        rootsOnly: parentID === null ? true : undefined,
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
        generation: result.sourceGeneration === undefined
          ? admitted
          : JSON.stringify([admitted, result.sourceGeneration]),
      };
    },
    async listChildren(id, signal) {
      const { items } = await contractResult(
        adapter.sessions.children({ id: id as SessionID }, call(signal)),
      );
      return items.map(contentSession);
    },
    listMessages: reportedPageRead({
      publication,
      bridge: function activeBridge() {
        return bridge;
      },
      session: function getSession(id, signal) {
        return core.getSession(id, signal);
      },
      presentSession: sessionWithRevert,
      read: function read(id, before, signal) {
        return contractResult(
          adapter.messages.list(omitUndefined({ id, before }), call(signal)),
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
        const key = id as SessionID;
        const result: MessagesSnapshotResult = scope?.validate
          ? { items: [] }
          : await contractResult(port.snapshot!(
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
            ? (await contractResult(port.metadata({ id: key }, call(owned))))
              .session
            : undefined);
        const session = fact
          ? sessionWithRevert(fact)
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
          changed || (!scope && latest.seq !== initial.seq)
        ) {
          throw new HarnessError(
            "capture-stale",
            "Transcript capture was replaced",
          );
        }
        const clock = { epoch: start, seq: latest.seq };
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
        const page: MessagePage = omitUndefined({
          ...buildMessagePage({
            session,
            items,
            older: result.older,
            from: { epoch: start, seq: initial.seq },
            clock,
            version,
            catchup: [],
            prompt: bare
              ? undefined
              : result.page
              ? activePagePrompt(result.page)
              : pagePrompt(items),
            questionTurns: questions?.turns(items),
            turns: pageReplyRanges(result.page) ??
              (bare ? undefined : pageTurnBoundaries(items)),
          }),
          revisions,
        });
        const entry = bare ? undefined : sink?.index?.snapshotEntry(id);
        return entry ? enrichPageTurns(page, entry.digest.turns) : page;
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
    const key = JSON.stringify([...names]);
    if (cached?.key === key) return cached.capabilities;
    function declared(member: Parameters<Declare>[0]): boolean {
      return names.has(member);
    }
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
      ...(options.digest && {
        digests: {
          scope: options.digest.scope.bind(options.digest),
          release: options.digest.release.bind(options.digest),
        },
      }),
      ...(options.externalTools && { externalTools: options.externalTools }),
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
              throw wireFailure(error);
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
      ...(prompt?.send && prompt.abort && declared("prompt.send") &&
        declared("prompt.abort") && {
        ...(deliveryPolicy?.queue === "native" &&
          { promptDelivery: true as const }),
        prompt: {
          ...(deliveryPolicy && { delivery: deliveryPolicy }),
          async prompt(input, operation) {
            return promptResult(
              await contractResult(
                prompt.send!(
                  promptInput(input),
                  call(
                    undefined,
                    operation?.beforePrompt ? promptPost(operation) : operation,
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
            if (!prompt.abort) {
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
          async replyPermission(input, operation) {
            const { requestID, optionId, message: note, sessionID } = input;
            await contractResult(
              permissions.reply!(
                omitUndefined({
                  requestID,
                  optionId,
                  note,
                  ownerSessionID: sessionID as SessionID,
                }),
                call(undefined, operation),
              ),
            );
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
      ...(catalog?.agents && declared("catalogs.session.agents") && {
        agents: {
          async listAgents(id, primary, signal) {
            const { items } = await contractResult(
              catalog.agents!({ id: id as SessionID }, call(signal)),
            );
            return items.filter(function allowed(agent) {
              return primary
                ? agent.primary !== false
                : agent.mention !== false;
            }).map(sessionAgent);
          },
        },
      }),
    };
    cached = { key, capabilities };
    return capabilities;
  }

  bindReportedReads(core, function activeReports() {
    return placed ? bridge : undefined;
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
      catalogSnapshots = {
        read({ directory, kind }) {
          return snapshots.read(directory, kind);
        },
        save({ directory, kind, value }) {
          snapshots.save(directory, kind, value);
        },
      };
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
