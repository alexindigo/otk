// SPDX-License-Identifier: LGPL-3.0-only
import { isOpencodeV2Version } from "./native-compatibility.ts";
import {
  clearStaleContinuationCompletion,
  sessionShellTerminal,
  settledCompletionState,
} from "./completion-provenance.ts";
import type { NativeMetadata } from "./native-metadata.ts";
import type { PublicFailureFact as PublicFailure } from "@otk/contract";
import type { NativeSessionView } from "./session-view.ts";
import { latestTerminal, type TerminalEvidence } from "./terminal-evidence.ts";
import {
  sessionListFacts,
  type SessionListInput,
  sessionListScope,
  V2SessionLists,
} from "./session-lists.ts";
import {
  isCorePromptPreflightCode,
  publicFailureReason,
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "./native-failures.ts";
import { EventRefresh } from "./event-refresh.ts";
import { projectEditor } from "./project-edit.ts";
import {
  type LocalProjectsResult,
  readLocalProjects,
} from "./local-projects.ts";
import { V2ProjectSeeds } from "./project-seeds.ts";
import { V2Providers } from "./providers.ts";
import type { ClaudeExternalRuntime } from "./claude-external.ts";
import { readNativeCredentialIdentities } from "./credential-identity.ts";
import { collectProviderUsage, readClaudeAccount } from "./provider-usage.ts";
import {
  affectedProjectDirectories,
  nativeProjectMetadata,
  type ProjectSeedsWirePayload,
  reportedProject,
  unpackProjectSeedsPayload,
  V2ProjectInventory,
} from "./project-presentation.ts";
import type {
  Adapter,
  AdapterCapabilities,
  Admission,
  Call,
  ContractFailure,
  EnvironmentView,
  Files,
  Instance,
  MessageReads,
  MessagesSnapshotCapability,
  NativeProjectListResult,
  ReaderReadInput,
  ReportPort,
  SessionFact,
  SessionFailureFact,
  SessionID,
  SessionReads,
  Storage,
  StreamID,
} from "@otk/contract";
import { createSerializedReview, reviewActivity } from "./activity-review.ts";
import {
  type ErrorObservation,
  sessionErrorMessage,
  SessionErrors,
} from "./session-errors.ts";
import type {
  AttachmentPolicy,
  DigestPolicy,
  EventDispatchPressure,
  MessagePolicy,
} from "./native-policies.ts";
import { type DiscoveredService, discoverV2 } from "./discovery.ts";
import {
  type DeliveryObservation,
  DeliveryObservations,
} from "./delivery-observations.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { type V2Event, V2Stream } from "./stream.ts";
import {
  type ActionOperation,
  callRead,
  isUnsupportedWaitError,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import {
  deliveryCoversTerminal,
  metadata,
  millis,
  projectV2Metadata,
  reportedSession,
  reportedSessionDetails,
  reportedSessionRead,
  session,
  type SessionFacts,
} from "./metadata.ts";
import { applyStartupChunks, runBoundedConcurrency } from "./startup-chunks.ts";
import { V2Catalogs } from "./catalogs.ts";
import { Transcript } from "./transcript.ts";
import {
  type NativeHead,
  type NativeHeadInput,
  type NativePositionInput,
  readNativeTranscriptHead,
  readNativeTranscriptPosition,
} from "./native-transcript-position.ts";
import { readNativeTranscriptFacts } from "./native-transcript-facts.ts";
import {
  liveTurnSelection,
  readNativeImages,
  readNativeUsage,
  type TranscriptFacts,
  type TranscriptInput,
  TranscriptReads,
} from "./transcript-reads.ts";
import { errorText } from "./classify.ts";
import { revertSession, sessionActions } from "./session-actions.ts";
import {
  needsQualifyingIdleCheck,
  NON_WORK_SWITCH_TYPES,
  readSessionActivity,
  withSessionActivity,
} from "./recency.ts";
import { commands } from "./commands.ts";
import { pendingReport, type PendingRoute, V2Pending } from "./pending.ts";
import { V2Prompt } from "./prompt.ts";
import { isInertSyntheticInboxItem, V2Shells } from "./shells.ts";
import { createShellEnvironmentProbe } from "./shell-liveness.ts";
import { createSessionTransfer, type SessionTransferDeps } from "./transfer.ts";
import { requestFailureRecord } from "./request-failure.ts";
import { V2SessionCache } from "./session-cache.ts";
import { sessionCreation } from "./session-create.ts";
import { contractActions } from "./contract-actions.ts";
import { contractReads } from "./contract-reads.ts";
import { hydratedFacts, sessionFactsSource } from "./hydrated-facts.ts";
import {
  hydrateResyncOwners,
  type WorkerSessionFactsBatch,
} from "./resync-owners.ts";
import { Messages, type NativeSession } from "./messages.ts";
import { awaitSignal } from "./native-readiness.ts";
import { localHistory } from "./history.ts";
import { apiImageAttachment } from "./task-images.ts";
import type { ToolHostCapability } from "@otk/contract";
import type { Endpoint } from "@opencode/client/service";
import { V2ClientMcpPeer } from "./client-mcp.ts";

export interface OpencodeV2ServerConfig {
  serviceFile: string;
  /** This service's own database in the start environment, if host-mappable. */
  nativeDbPath?: string;
  /** The managed container's transaction port for the private auth handoff. */
  upgradeDatabase?: Pick<
    NonNullable<SessionTransferDeps["credentials"]>,
    "root" | "write"
  >;
  harness: {
    requestms: number;
    reconnectmax: number;
    heartbeattimeout: number;
  };
  messages: MessagePolicy;
  digest?: DigestPolicy;
  catalogs?: { pending: number; concurrency: number };
  attachments?: AttachmentPolicy;
  claude?: ClaudeExternalRuntime;
  toolSignIns?: V2Providers["tools"];
  activityReviewMs?: number;
  report: ReportPort;
  admission?: Admission;
  storage?: Storage;
  catalogSnapshots?: import("@otk/contract").CatalogSnapshots;
  /** Worker-hosted reader keeping persistent SQLite reads off the serving thread. */
  reader?(
    input: ReaderReadInput,
    signal: AbortSignal,
  ): Promise<{ served: boolean; value?: unknown }>;
  /** Start stream supervision in the background instead of blocking adapter.start() on first admission. */
  superviseStartup?: boolean;
}

/** Project a permanent pre-admission stream failure to a safe ContractFailure
 * with credentials redacted via publicFailureReason. */
export function permanentStreamProblem(error: unknown): ContractFailure {
  if (error instanceof HarnessError) {
    return {
      outcome: error.outcome,
      code: error.code,
      text: error.text,
    };
  }
  if (error instanceof OperationFailure) {
    return {
      outcome: error.outcome,
      code: error.code,
      text: error.text,
      diagnosticID: error.diagnosticID,
    };
  }
  return {
    outcome: "unavailable",
    code: "native.unavailable",
    text: error instanceof Error
      ? publicFailureReason(error.message)
      : "The OpenCode V2 service is unavailable.",
  };
}
type MetadataRefresh = {
  event: V2Event;
  execution?: V2Event;
  terminalExecution?: V2Event;
  terminalFailure?: PublicFailure;
  executionStarted?: boolean;
  failure?: PublicFailure;
  retry?: V2Event;
  shellEnd?: number;
  projects?: boolean;
};

/** Keep diagnostic causes private while retaining the client's public evidence. */
function sessionRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
  text = "The session read could not be completed.",
) {
  return callRead({ signal }, read, text);
}

function transcriptRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  return sessionRead(signal, read, "The message read could not be completed.");
}

function startupCancelled(): DOMException {
  return new DOMException("Opencode V2 bootstrap stopped", "AbortError");
}

/** Structural topology events that require a full inventory resync.
 * Routine session/shell SSE events update via per-session metadata refreshes
 * and must never re-queue "inventory" while a resync is in flight. */
export function isInventoryInvalidationEvent(type: string): boolean {
  return /^(worktree\.(updated|resolved)|location\.shutdown)$/.test(type);
}

/** Job events carry their session inside info, not the outer event scope. */
export function jobUpdatedSessionID(
  event: { type: string; data?: Record<string, unknown> },
): string | undefined {
  if (event.type !== "experimental.job.updated") return;
  const info = event.data?.info;
  if (!info || typeof info !== "object" || Array.isArray(info)) return;
  const sid = Reflect.get(info, "sessionID");
  return typeof sid === "string" && sid.length > 0 && sid !== "global"
    ? sid
    : undefined;
}

/** Managed-service connection, native identity and capability composition. */
/** Map V2 session read purposes onto dedicated admission lanes so background
 * metadata refreshes never contend with prompt-send control reads. */
export function sessionReadLane(
  purpose: "send" | "metadata" | "interactive",
): "control" | "activity" | "interactive" {
  switch (purpose) {
    case "send":
      return "control";
    case "metadata":
      return "activity";
    case "interactive":
      return "interactive";
  }
}

export class OpencodeV2ServerAdapter implements Adapter {
  #toolEndpoint?: Endpoint;
  readonly #toolPeers = new Set<V2ClientMcpPeer>();
  readonly #toolHost: ToolHostCapability = {
    attach: (input) => {
      const peer = new V2ClientMcpPeer(input, this.#toolEndpoint, {
        diagnostic: this.diagnostic,
      });
      this.#toolPeers.add(peer);
      return {
        update: (next) => peer.update(next),
        close: () => {
          peer.close();
          this.#toolPeers.delete(peer);
        },
      };
    },
  };
  readonly start: Instance["start"] = async (input, call) => {
    await this.#start(
      call,
      input.environment.facets.files,
      input.retainedSessions,
      input.environment.facets.home?.path,
      input.environment,
    );
    return {};
  };
  readonly stop: Instance["stop"] = async () => {
    await this.#stop();
    return {};
  };
  readonly retire: Instance["retire"] = async () => {
    await this.#stop();
    return {};
  };
  readonly sessions: SessionReads = {
    identities: (input, { signal }) =>
      sessionRead(signal, async () => ({
        items: (await this.#readIdentities(input.ids, signal)).map(
          function fact(row) {
            return {
              id: row.id as SessionID,
              workspace: { kind: "directory", path: row.directory },
              ...(row.parentID ? { parentID: row.parentID as SessionID } : {}),
            };
          },
        ),
      })),
    get: ({ id, purpose }, { signal }) =>
      sessionRead(signal, async () => {
        if (purpose === "route") {
          return { session: await this.readReportedSession(id, signal) };
        }
        if (purpose === "hydrate") {
          return { session: await this.#hydrateSession(id, signal) };
        }
        const { raw, value } = await this.#readSession(
          id,
          signal,
          purpose === "send",
        );
        return { session: reportedSessionDetails(value, metadata(raw)) };
      }),
    list: (input, { signal }) =>
      sessionRead(signal, async () => {
        const page = await this.#readSessionList(
          sessionListScope(input),
          signal,
        );
        return sessionListFacts(page);
      }),
    children: ({ id }, { signal }) =>
      sessionRead(signal, async () => ({
        items: await this.#readChildren(id, signal, reportedSessionDetails),
      })),
  };
  readonly sessionCreation: ReturnType<typeof sessionCreation>;
  readonly messages: MessageReads = {
    list: ({ id, before, priority }, { signal }) =>
      transcriptRead(signal, async () => {
        await this.#errors.retryHistory(id);
        const result = await this.transcript.listFacts(
          id,
          before,
          signal,
          priority === "foreground",
        );
        const session = result.page?.session;
        if (session) {
          session.failure = this.#errors.snapshot(id);
          session.error = sessionErrorMessage(session.failure);
        }
        return result;
      }),
    get: ({ id, messageID }, { signal }) =>
      transcriptRead(signal, async () => {
        const message = await this.transcript.readRepair(id, messageID, signal);
        return message ? { message } : {};
      }),
  };
  readonly messagesSnapshot: Required<MessagesSnapshotCapability> = {
    snapshot: ({ id, before, scope }, { signal }) =>
      transcriptRead(
        signal,
        () => this.transcript.readSnapshotFacts(id, before, scope, signal),
      ),
    metadata: ({ id }, { signal }) =>
      transcriptRead(
        signal,
        () => this.transcript.readSnapshotMetadata(id, signal),
      ),
  };
  readonly capabilities: AdapterCapabilities;
  readonly #deliveryObservations = new DeliveryObservations(
    () => this.config.storage,
  );
  readonly #deliveryWrites = new Set<Promise<void>>();
  readonly catalogs?: V2Catalogs;
  readonly stream: V2Stream;
  readonly providers: V2Providers;
  readonly transcript: Transcript;
  readonly pending: V2Pending;
  readonly prompts: V2Prompt;
  readonly #shells = new V2Shells();
  #environment?: EnvironmentView;
  readonly #shellProbe = createShellEnvironmentProbe(() => this.#environment);
  #run?: { files?: Files; home?: string };
  #retainedSessions: readonly SessionID[] = [];
  #stopping?: Promise<void>;
  #reportStream?: StreamID;
  readonly #projectInventory = new V2ProjectInventory();
  #sessionBatch?: SessionFact[];
  readonly #cache = new V2SessionCache();
  #running = new Map<string, number>();
  #activityReview?: Promise<void>;
  #activityReviewGuard?: ReturnType<typeof createSerializedReview>;
  #finished = new Map<string, TerminalEvidence>();
  #workObserved = new Set<string>();
  #version = "";
  #generation = 0;
  #resyncHasProblem = false;
  #readerConnected = false;
  #lists = new V2SessionLists();
  #activityCurrent = false;
  #refresh?: EventRefresh;
  #metadataRefresh = new Map<string, MetadataRefresh>();
  #inventoryChanges?: Map<string, PendingRoute | undefined>;
  #requestCoverage = new Set<string>();
  /** Sessions whose request coverage verdict has been reported this epoch. */
  #coverageReported = new Set<string>();
  #executionRevision = 0;
  #activeRead?: { revision: number; value: Promise<Record<string, unknown>> };
  #errors = new SessionErrors(
    (id, state) => {
      const entry = this.#cache.row(id);
      this.transcript.error(id, state);
      if (entry) this.#upsert(entry, state);
    },
    (id) =>
      !!this.#run &&
      !!this.#cache.row(id),
    (id) => this.#run ? this.#cache.row(id)?.attention.errorState : undefined,
  );
  constructor(
    readonly config: OpencodeV2ServerConfig,
    initial?: DiscoveredService,
    readonly diagnostic: (error: unknown) => void = () => {},
    fetcher: typeof fetch = fetch,
    dispatch?: (pressure: EventDispatchPressure) => void,
    readonly phase?: (phase: string) => void,
  ) {
    this.#version = initial?.version ?? "";
    let diagnosed: string | undefined;
    this.stream = new V2Stream(
      {
        admission: async function acquire(signal, lane) {
          if (config.admission) {
            const lease = await config.admission.acquire({
              lane: lane === "interactive" ? "foreground" : lane,
            }, { signal });
            return lease.release.bind(lease);
          }
          return function release() {};
        },
        discover: async (signal) => {
          const service = await discoverV2(config.serviceFile, signal);
          const identity =
            `${service.endpoint.url}\n${service.pid}\n${service.version}`;
          if (!isOpencodeV2Version(service.version) && diagnosed !== identity) {
            diagnosed = identity;
            diagnostic(
              new Error(
                service.version
                  ? `OpenCode ${service.version} is outside the 2.x API line; trying the V2 adapter.`
                  : "OpenCode did not report a version; trying the V2 adapter.",
              ),
            );
          }
          return service;
        },
        resync: (client, signal, generation) =>
          this.#resync(client, signal, generation),
        event: (event, client, signal, generation, replay) =>
          this.#event(event, client, signal, generation, replay),
        connected: (client, generation) => {
          this.#toolEndpoint = client.service.endpoint;
          for (const peer of this.#toolPeers) {
            peer.reconnect(this.#toolEndpoint);
          }
          this.phase?.("v2-generation-ready");
          this.#activityCurrent = true;
          this.#version = client.service.version;
          this.#generation = generation;
          this.providers.tools?.retire();
          this.#lists.reset();
          this.catalogs?.reset();
          config.report.status({
            state: "connected",
            ...(this.#resyncHasProblem ? {} : { problem: null }),
            runtimeVersion: this.#version,
            ...(this.#readerConnected && { readerSetupChanged: true as const }),
          });
          this.#readerConnected = true;
          if (this.#reportStream) {
            config.report.sessions({
              stream: this.#reportStream,
              bootstrapped: true,
            });
          }
          this.#activityReviewGuard?.cancel();
          const review = this.#activityReviewGuard = createSerializedReview(
            client.signal,
            (signal, current) =>
              this.#reviewActivity(
                client,
                signal,
                () => current() && generation === this.#generation,
              ),
          );
          this.#activityReview = (async () => {
            if (!client.signal.aborted && this.#shells.sessions().length) {
              await review.run();
            }
            await reviewActivity(
              client.signal,
              async () => {
                if (this.#running.size || this.#shells.sessions().length) {
                  await review.run();
                }
              },
              config.activityReviewMs,
            );
          })();
        },
        disconnected: (generation) => {
          this.#resetGeneration(generation);
          config.report.status({ state: "reconnecting" });
        },
        failed: (error, generation) => {
          this.#resetGeneration(generation);
          config.report.status({
            state: "unavailable",
            problem: permanentStreamProblem(error),
          });
        },
        diagnostic,
        dispatch: dispatch
          ? (pressure) =>
            dispatch({ ...pressure, refresh: this.#refresh?.pressure })
          : undefined,
      },
      { ...config.harness, ...config.messages, heartbeattimeout: 45 },
      fetcher,
    );
    const transcriptOptions = {
      storage: () => config.storage,
      reports: {
        port: config.report,
        stream: () => this.#reportStream,
      },
      client: () => this.stream.readClient,
      sequence: async (
        input: NativePositionInput,
        lifetime: AbortSignal,
      ) => {
        if (config.reader) {
          const value = await this.#readWorkerTranscriptMember<
            { native: boolean; seq?: number }
          >(
            config.reader,
            { member: "transcript.position", input },
            lifetime,
          );
          return value?.seq;
        }
        const native = this.#nativeTranscript(lifetime);
        if (!native) return;
        return await readNativeTranscriptPosition(
          native.source,
          input,
          native.signal,
        );
      },
      head: async (input: NativeHeadInput, lifetime: AbortSignal) => {
        if (config.reader) {
          const value = await this.#readWorkerTranscriptMember<
            { native: boolean; head: NativeHead | null }
          >(
            config.reader,
            { member: "transcript.head", input },
            lifetime,
          );
          return value?.head ?? null;
        }
        const native = this.#nativeTranscript(lifetime);
        if (!native) return null;
        return await readNativeTranscriptHead(
          native.source,
          input,
          native.signal,
          diagnostic,
        );
      },
      ...((config.reader || config.nativeDbPath) && {
        facts: async (
          input: TranscriptInput,
          lifetime: AbortSignal,
          messages: Messages,
          observed?: NativeSession,
          lane: "foreground" | "background" = "foreground",
        ) => {
          if (config.reader) {
            const client = messages.client();
            const signal = AbortSignal.any([lifetime, client.signal]);
            const sessionID = ids.decode(input.sessionID);
            const raw = observed ?? await client.read(
              (api) => api.session.get({ sessionID }, { signal }),
              signal,
              lane === "background" ? "background" : "interactive",
            );
            if (raw.id !== sessionID) {
              throw new Error("V2 transcript session changed");
            }
            const value = await this.#readWorkerTranscriptMember<
              { native: boolean; facts?: TranscriptFacts }
            >(
              config.reader,
              { member: "transcript.facts", input: { input, raw } },
              signal,
            );
            return value?.facts ??
              await new TranscriptReads(messages, () => undefined).facts(
                { ...input, live: input.live ?? liveTurnSelection(raw) },
                signal,
              );
          }
          const native = this.#nativeTranscript(lifetime);
          return native
            ? await readNativeTranscriptFacts(
              native.source,
              messages,
              input,
              native.signal,
              lane,
              observed,
            )
            : await new TranscriptReads(messages, () => undefined).facts(
              input,
              lifetime,
            );
        },
      }),
      policy: config.messages,
      recoveredFailure: (
        id: string,
        failure: PublicFailure,
      ) => this.#errors.enrich(id, failure),
      diagnostic,
    };
    this.transcript = new Transcript(transcriptOptions);
    if (config.digest && config.catalogs) {
      this.catalogs = new V2Catalogs(
        () => this.stream.readClient,
        async (id, signal) =>
          (await this.stream.readClient.read(
            (api) => api.session.get({ sessionID: ids.decode(id) }, { signal }),
            signal,
            "interactive",
          )).location.directory,
        config.digest,
        { ...config.catalogs, requestms: config.harness.requestms },
        diagnostic,
        () => config.catalogSnapshots,
        () => this.#run?.files,
      );
    }
    const readPendingClient = () => this.stream.readClient;
    this.pending = new V2Pending(
      () => this.stream.client,
      (id) => {
        const directory = this.#cache.directory(id);
        return directory ? { directory } : undefined;
      },
      this.#reportPending.bind(this),
      // Inventory-first requests keep their facts for a later outcome.
      (sessionID, requestID, request) =>
        void this.#errors.retainHistory(
          sessionID,
          `observe:${requestID}`,
          () =>
            this.transcript.requests.observe({
              id: requestID,
              sessionID,
              request,
            }),
        ).catch((error) => this.diagnostic(error)),
      (row, removed) =>
        this.#inventoryChanges?.set(
          `${row.kind}:${row.id}`,
          removed ? undefined : row,
        ),
      this.#reportPending.bind(this),
      readPendingClient,
      (value) => {
        const stream = this.#reportStream;
        if (stream) config.report.requestsAtLocation?.({ stream, ...value });
      },
      () => this.stream.connected,
    );
    this.prompts = new V2Prompt(
      () => this.stream.client,
      config.attachments,
      (id, operation) =>
        this.#shells.interrupt(this.stream.client, id, operation),
      (id, messageID, origin) =>
        this.transcript.submission(id, messageID, origin),
      this.transcript.reader,
      diagnostic,
    );
    this.providers = new V2Providers(
      () => this.stream.client,
      config.claude,
      this.catalogs && (async ({ directory }, signal) => {
        const resolved = directory ?? (await this.stream.readClient.read(
          (api) => api.location.get({}, { signal }),
          signal,
          "interactive",
        )).directory;
        return this.catalogs!.readAgentModels(resolved, signal);
      }),
      config.toolSignIns,
      async (signal) => {
        if (!signal) return;
        const native = this.#nativeTranscript(signal);
        if (native) {
          return await readNativeCredentialIdentities(
            native.source,
            native.signal,
          );
        }
      },
      async (signal) => {
        const client = this.stream.client;
        const active = AbortSignal.any([signal, client.signal]);
        return await collectProviderUsage({
          native: this.#nativeTranscript(active)?.source,
          home: this.#run?.home,
          files: this.#run?.files,
          nativeLimits: async (bounded) =>
            (await client.read(
              (api) => api.experimental.usage.limits(),
              bounded,
              "interactive",
            )).data,
        }, active);
      },
      (signal) => readClaudeAccount(this.#run?.home, this.#run?.files, signal),
    );
    this.providers.observe(() =>
      config.report.status({ changed: ["providers"] })
    );
    const stream = this.stream;
    const nativeReads = !!config.nativeDbPath;
    const usage: Parameters<typeof contractReads>[2] = nativeReads
      ? {
        detail: async (id, turnID, signal) => {
          const native = this.#nativeTranscript(signal);
          if (!native) {
            throw new HarnessError(
              "unavailable",
              "The native usage index is unavailable.",
            );
          }
          return await readNativeUsage(
            native.source,
            new Messages(() => stream.readClient),
            id,
            turnID,
            native.signal,
          );
        },
      }
      : undefined;
    const images: Parameters<typeof contractReads>[3] =
      config.attachments || nativeReads
        ? {
          list: async (input, signal) => {
            const native = this.#nativeTranscript(signal);
            if (!native) {
              throw new HarnessError(
                "unavailable",
                "The native image index is unavailable.",
              );
            }
            return await readNativeImages(
              native.source,
              new Messages(() => stream.readClient),
              input,
              native.signal,
            );
          },
          async attachment(input, signal) {
            const client = stream.readClient;
            const [item] = await apiImageAttachment(
              new Messages(() => client),
              input,
              config.attachments?.maxbytes ?? input.maxBytes,
              signal,
            );
            return item?.part ?? null;
          },
        }
        : undefined;
    const projectEdit = projectEditor(
      () => this.stream.client,
      (project) => {
        this.catalogs?.catalogs.invalidateProject(project.id);
        const update = nativeProjectMetadata({ ...project });
        if (update && this.#reportStream) {
          config.report.projects({
            stream: this.#reportStream,
            upsert: [reportedProject(update)],
            origin: "edit",
          });
        }
      },
    );
    const terminate = (
      id: string,
      shellID: string,
      operation?: ActionOperation,
    ) => this.#shells.terminate(this.stream.client, id, shellID, operation);
    const submit = (
      input: Parameters<V2Prompt["prompt"]>[0],
      operation?: ActionOperation,
    ) =>
      this.#action(
        input.sessionID,
        "prompt",
        operation,
        () =>
          this.#admit(
            input.sessionID,
            () => this.prompts.prompt(input, operation),
          ),
      );
    const commandActions = commands(
      () => this.stream.client,
      config.attachments,
      this.catalogs
        ? (id, signal) => this.catalogs!.listCommands(id, signal)
        : undefined,
    );
    const runCommand = commandActions.command;
    commandActions.command = (input, operation) =>
      this.#action(
        input.sessionID,
        "command",
        operation,
        () => runCommand(input, operation),
      );
    const actions = sessionActions({
      client: () => this.stream.client,
      observed: (raw) => {
        this.transcript.observe(raw);
        // Metadata actions publish terminal facts, never execution ownership.
        if (this.#activityCurrent) {
          this.#upsert(this.#metadata(raw, this.#running.has(raw.id)));
        } else {
          this.#merge(metadata(raw));
        }
      },
      removed: async (id, operation) => {
        const client = this.stream.client;
        const native = ids.decode(id);
        // Preserve last-known metadata without blocking a lifetime mutation
        // behind unrelated finite reads (for example a delayed seen lookup).
        const metadata = this.#cache.row(id) ?? this.#metadata(
          await client.read(
            (api) =>
              api.session.get({ sessionID: native }, {
                signal: operation?.signal,
              }),
            operation?.signal,
            "interactive",
          ),
          this.#activityCurrent && this.#running.has(native),
        );
        const generation = this.#generation;
        await client.effect(
          (api) => api.session.remove({ sessionID: native }),
          operation,
        );
        await this.#deleted(id, metadata, generation);
      },
    });
    // Native action diagnostics keep the HTTP and event observations independent.
    const runShell = actions.shell.shell;
    actions.shell.shell = (input, operation) =>
      this.#action(
        input.sessionID,
        "shell",
        operation,
        () => runShell(input, operation),
      );
    const compact = actions.sessionActions.compact;
    actions.sessionActions.compact = (id, model, operation) =>
      this.#action(
        id,
        "compact",
        operation,
        () => compact(id, model, operation),
      );
    this.sessionCreation = sessionCreation(() => this.stream.client, (raw) => {
      this.transcript.observe(raw);
      this.#merge(metadata(raw));
    });
    const subscriptions = (id: string, count: number) => {
      this.transcript.subscriptions(id, count, false);
      if (count) this.#reportPendingCoverage(id);
      if (!count) this.#errors.release(id);
    };
    const liveDemand = (
      sessionIDs: readonly SessionID[],
      signal: AbortSignal,
      held: boolean,
    ) => {
      signal.throwIfAborted();
      for (const id of sessionIDs) {
        if (!ids.is(id)) continue;
        subscriptions(id, held ? 1 : 0);
        if (held) {
          if (
            this.#cache.row(id)?.parentID || this.transcript.isHelperChild(id)
          ) {
            this.transcript.hold(id, true);
          } else {
            const nativeID = ids.decode(id);
            const active = this.#running.has(nativeID) ||
              this.#shells.busy(nativeID);
            this.transcript.reconcileActiveHold(id, active);
          }
        } else {
          this.transcript.hold(id, false);
        }
      }
      return Promise.resolve({});
    };
    this.capabilities = Object.freeze(
      {
        "tools.host": this.#toolHost,
        ...contractActions(
          actions,
          commandActions,
          this.prompts,
          submit,
          terminate,
        ),
        ...this.pending.contract,
        ...contractReads(
          this.transcript,
          this.catalogs,
          usage,
          images,
          config.nativeDbPath && config.attachments
            ? localHistory(
              (signal) => this.#nativeTranscript(signal),
              config.attachments,
            )
            : undefined,
          () => config.report.status({ changed: ["catalogs.directory"] }),
        ),
        providers: this.providers.contract(),
        "sessions.create": this.sessionCreation,
        "messages.snapshot": this.messagesSnapshot,
        "sessions.live": {
          retainedInventory: true,
          hold: ({ ids }, { signal }) => liveDemand(ids, signal, true),
          release: ({ ids }, { signal }) => liveDemand(ids, signal, false),
        },
        "sessions.transfer": createSessionTransfer({
          client: () => this.stream.client,
          catalogs: () => this.catalogs,
          messages: () => this.transcript.reader,
          shells: () => this.#shells,
          ...(config.upgradeDatabase && config.nativeDbPath && {
            credentials: {
              ...config.upgradeDatabase,
              database: config.nativeDbPath,
              changed: () => this.providers.changed(),
            },
          }),
        }),
        "projects.native": {
          ...projectEdit,
          list: (_, call) =>
            callRead(call, (signal) => this.readProjects(signal)),
        },
        activity: {
          activeSessions: (_, call) =>
            callRead(
              call,
              async (signal) => ({ count: await this.activeSessions(signal) }),
            ),
        },
      } satisfies AdapterCapabilities,
    );
  }
  async #readWorkerTranscriptMember<T extends { native: boolean }>(
    reader: NonNullable<OpencodeV2ServerConfig["reader"]>,
    input: ReaderReadInput,
    lifetime: AbortSignal,
  ): Promise<T | undefined> {
    const generation = this.stream.readSignal;
    const signal = generation
      ? AbortSignal.any([lifetime, generation])
      : lifetime;
    signal.throwIfAborted();
    const result = await awaitSignal(reader(input, signal), signal);
    signal.throwIfAborted();
    const value = result.served ? result.value as T | undefined : undefined;
    return value?.native ? value : undefined;
  }
  #nativeTranscript(lifetime: AbortSignal) {
    const path = this.config.nativeDbPath, files = this.#run?.files;
    const generation = this.stream.readSignal;
    if (!path || !files || !generation) return;
    return {
      source: { path, files, admission: this.config.admission },
      signal: AbortSignal.any([lifetime, generation]),
    };
  }

  async #start(
    { signal }: Call,
    files: Files | undefined,
    retainedSessions: readonly SessionID[] = [],
    home?: string,
    environment?: EnvironmentView,
  ): Promise<void> {
    signal.throwIfAborted();
    if (this.#run || this.#stopping) {
      throw new HarnessError("started", "Harness is already started");
    }
    const run = this.#run = { files, home };
    this.#environment = environment;
    this.#readerConnected = false;
    this.#retainedSessions = retainedSessions;
    const { config } = this;
    this.transcript.start();
    this.catalogs?.start();
    // The typed members declare themselves; these extra names are report feeds.
    config.report.status({
      state: "connecting",
      runtimeVersion: this.#version || undefined,
      requestFeeds: ["permissions.feed", "questions.feed", "forms.feed"],
    });
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => {
      cancelled.reject(startupCancelled());
      void this.#stop().catch(this.diagnostic);
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      await Promise.race([
        this.transcript.requests.initialize(),
        cancelled.promise,
      ]);
      signal.throwIfAborted();
      if (this.#run !== run) {
        throw startupCancelled();
      }
      await Promise.race([
        this.stream.start({ awaitAdmission: !config.superviseStartup }),
        cancelled.promise,
      ]);
      signal.throwIfAborted();
    } catch (error) {
      if (this.#run === run) await this.#stop();
      else await this.#stopping;
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  #stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    if (!this.#run) return Promise.resolve();
    this.#run = undefined;
    this.#environment = undefined;
    this.#toolEndpoint = undefined;
    for (const peer of this.#toolPeers) peer.close();
    this.#toolPeers.clear();
    this.#retainedSessions = [];
    this.providers.tools?.retire();
    this.#closeReportStream();
    this.#projectInventory.clear();
    const stream = this.stream.stop();
    return this.#stopping = this.#joinStop(stream).finally(() => {
      this.#stopping = undefined;
    });
  }

  async #joinStop(stream: Promise<void>): Promise<void> {
    this.#errors.reset();
    await this.catalogs?.stop();
    await stream;
    this.#activityReviewGuard?.cancel();
    this.#activityReviewGuard = undefined;
    await this.#activityReview;
    await this.#refresh?.stop();
    await Promise.all(this.#deliveryWrites);
    await this.transcript.stop();
    await this.prompts.stop();
    this.pending.clear();
    this.#running.clear();
    this.#shells.clear();
    this.#finished.clear();
    this.#workObserved.clear();
    this.#cache.clear();
  }
  #resetGeneration(generation: number): void {
    this.#resyncHasProblem = false;
    this.#activityReviewGuard?.cancel();
    this.#activityReviewGuard = undefined;
    this.#refresh?.cancel();
    this.#metadataRefresh.clear();
    this.#inventoryChanges = undefined;
    this.#activeRead = undefined;
    this.#activityCurrent = false;
    this.#requestCoverage.clear();
    this.#coverageReported.clear();
    this.#completion.clear();
    this.#completionReads.clear();
    this.#completionCandidates.clear();
    this.#admissions.clear();
    this.pending.uncertain();
    this.transcript.disconnect();
    this.#generation = generation;
    this.providers.tools?.retire();
    this.#lists.reset();
    for (const entry of this.#cache.entries()) {
      this.#upsert(
        {
          ...entry,
          activityAuthority: "stale",
        },
        undefined,
        { withdrawCompletion: true },
      );
    }
    this.#closeReportStream();
  }
  #closeReportStream(): void {
    const stream = this.#reportStream;
    this.#reportStream = undefined;
    if (stream) this.config.report.close({ stream });
  }

  #projectSeeds = new V2ProjectSeeds();
  async readProjects(signal: AbortSignal): Promise<NativeProjectListResult> {
    const { projects, directories, observed } = await this.#readProjectScope(
      signal,
    );
    this.#projectInventory.observe(projects, undefined, observed);
    return { projects, directories };
  }

  async #readProjectScope(
    signal: AbortSignal,
    directory?: string,
    lane: "activity" | "background" = "background",
  ): Promise<LocalProjectsResult> {
    if (this.config.reader) {
      const result = await awaitSignal(
        this.config.reader(
          {
            member: "projects.seeds",
            input: directory === undefined ? {} : { directory },
          },
          signal,
        ),
        signal,
      );
      if (result.served) {
        return unpackProjectSeedsPayload(
          result.value as ProjectSeedsWirePayload | LocalProjectsResult,
        );
      }
    }
    const path = this.config.nativeDbPath;
    const native = path ? this.#nativeTranscript(signal) : undefined;
    return await readLocalProjects(
      this.#projectSeeds,
      this.stream.readClient,
      path ?? this.config.serviceFile,
      native?.source,
      signal,
      this.config.digest?.batch ?? 64,
      this.diagnostic,
      directory,
      lane,
    );
  }

  async readReportedSession(
    id: SessionID,
    signal: AbortSignal,
  ): Promise<SessionFact> {
    const sessionID = ids.decode(id);
    const raw = await this.#readSessionScalar(
      this.stream.readClient,
      sessionID,
      signal,
    );
    this.#observeSessionLocation(id, raw.location);
    return reportedSessionRead(session(raw));
  }

  async #readIdentities(keys: readonly string[], signal?: AbortSignal) {
    keys.forEach(ids.decode);
    const result = [];
    for (const key of new Set(keys)) {
      try {
        const raw = await this.#readSessionScalar(
          this.stream.readClient,
          ids.decode(key),
          signal,
        );
        signal?.throwIfAborted();
        result.push({
          id: key,
          directory: raw.location.directory,
          ...(raw.parentID ? { parentID: ids.encode(raw.parentID) } : {}),
        });
      } catch (error) {
        if (error instanceof V2MissingSession) continue;
        throw error;
      }
    }
    return result;
  }

  #readSessionScalar(
    client: V2Client,
    sessionID: string,
    signal?: AbortSignal,
    lane: "interactive" | "control" = "interactive",
  ) {
    return client.read(
      function readScalar(api) {
        return api.session.get({ sessionID }, { signal });
      },
      signal,
      lane,
    );
  }

  async #readSession(
    id: string,
    signal: AbortSignal | undefined,
    send: boolean,
  ) {
    const native = ids.decode(id);
    const client = send ? this.stream.client : this.stream.readClient;
    const scalar = await this.#readSessionScalar(
      client,
      native,
      signal,
      sessionReadLane(send ? "send" : "interactive") as
        | "control"
        | "interactive",
    );
    const raw = send
      ? scalar
      : await withSessionActivity(client, scalar, signal, "bulk");
    this.#observeSessionLocation(id, raw.location);
    if (!send) this.transcript.observe(raw);
    const value = await revertSession(client, raw, signal);
    return { raw, value: send ? value : this.#sessionErrors(value) };
  }

  async #readSessionList(
    input: SessionListInput,
    signal = new AbortController().signal,
  ) {
    const result = await this.#lists.readFrom(input, signal, () => ({
      client: this.stream.readClient,
      db: undefined,
    }));
    for (const row of result.items) this.#merge(row);
    return result;
  }

  async #readChildren<T>(
    id: string,
    signal: AbortSignal | undefined,
    project: (
      value: Omit<NativeSessionView, "revert">,
      evidence: NativeMetadata,
    ) => T,
  ): Promise<T[]> {
    const native = ids.decode(id), result: T[] = [], seen = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.stream.readClient.read(
        (api) =>
          api.session.list(
            cursor
              ? { cursor, limit: 200 }
              : { parentID: native, limit: 200, order: "desc" },
            { signal },
          ),
        signal,
        "interactive",
      );
      for (const item of page.data) {
        const raw = needsQualifyingIdleCheck(
            item,
            this.#finished.get(ids.encode(item.id)),
          )
          ? await withSessionActivity(
            this.stream.readClient,
            item,
            signal,
            "interactive",
          )
          : item;
        const value = this.#sessionErrors(session(raw));
        const row = metadata(raw);
        result.push(project(value, row));
        this.#merge(row);
      }
      const next = page.cursor.next;
      if (next && (seen.has(next) || !page.data.length)) {
        throw new HarnessError(
          "native.unavailable",
          "Child cursor did not advance",
          {
            reason: "Child cursor did not advance",
          },
        );
      }
      if (next) seen.add(next);
      cursor = next ?? undefined;
    } while (cursor);
    return result;
  }

  #observeSessionLocation(
    id: string,
    location: Parameters<V2Pending["locateOwner"]>[1],
  ): void {
    this.#cache.observeDirectory(id, location.directory);
    this.pending.locateOwner(id, location);
  }

  #reportPending(id: string, op: Parameters<V2Pending["changed"]>[1]): void {
    const stream = this.#reportStream;
    if (!stream) return;
    const input = pendingReport(stream, id, op);
    if (input) this.config.report.requests(input);
    if (op.op === "permission.upsert") {
      void this.pending.enrichPermission(op.request.id, this.#refresh?.signal)
        ?.catch(this.diagnostic);
    }
  }

  #reportPendingCoverage(id: string): void {
    const stream = this.#reportStream;
    const directory = this.#cache.directory(id);
    if (!stream || !directory) return;
    this.#coverageReported.add(id);
    const views = this.pending.viewIDs(id);
    for (const kind of ["permission", "form", "question"] as const) {
      const inventory = kind === "question" ? "form" : kind;
      this.config.report.requests({
        stream,
        session: id as SessionID,
        complete: {
          kind,
          ids: views[kind],
          authority:
            this.#requestCoverage.has(JSON.stringify([inventory, directory]))
              ? "current"
              : "unknown",
        },
      });
    }
  }

  #reportProjects(
    { projects, directories, observed }: LocalProjectsResult,
    directory?: string,
  ): void {
    const stream = this.#reportStream;
    if (!stream) return;
    this.#projectInventory.observe(projects, directory, observed);
    this.config.report.projects({
      stream,
      upsert: projects,
      ...(directory === undefined ? {} : { directoryScope: [directory] }),
      directories: {
        items: directories,
        complete: { authority: "current" },
      },
    });
  }
  #projectEntry(
    entry: NativeMetadata,
    options?: {
      liveActivity?: boolean;
      withdrawCompletion?: boolean;
      errors?: SessionFailureFact;
      previous?: NativeMetadata;
      authority?: NativeMetadata["activityAuthority"];
      activeRun?: boolean;
      activeStartedAt?: number;
      preserveStaleStatus?: boolean;
      recordTerminal?: boolean;
    },
  ): NativeMetadata {
    const previous = options?.previous ?? this.#cache.row(entry.id);
    const liveActivity = options?.liveActivity ?? this.#activityCurrent;
    const terminal = latestTerminal(
      this.#finished.get(entry.id),
      entry.activity,
    );
    if (options?.recordTerminal && terminal.terminal) {
      this.#finished.set(entry.id, terminal);
    }
    const nativeID = ids.decode(entry.id);
    let work: NonNullable<NativeMetadata["activity"]>["work"] | undefined;
    if (liveActivity) {
      const run = this.#running.get(nativeID);
      const terminalShells = this.#shells.terminals(nativeID);
      const runID = run === undefined ? undefined : `execution:${run}`;
      const startedAt = runID
        ? [entry, previous].map((row) =>
          row?.activity?.work?.items?.find((item) => item.id === runID)
            ?.startedAt
        ).find((start) => start !== undefined)
        : undefined;
      work = {
        keys: [
          ...(runID ? [runID] : []),
          ...this.#shells.keys(nativeID),
        ],
        fresh: true,
        shellsComplete: true,
        ...(terminalShells.length ? { terminalShells } : {}),
        items: [
          ...(runID
            ? [{
              id: runID,
              kind: "execution" as const,
              label: "Execution",
              title: entry.title,
              startedAt,
            }]
            : []),
          ...this.#shells.items(nativeID),
        ],
      };
    } else if (options?.activeRun !== undefined) {
      if (options.activeRun) {
        const runID = options.activeStartedAt
          ? `execution:${options.activeStartedAt}`
          : `execution:${nativeID}`;
        const startedAt = options.activeStartedAt ??
          previous?.activity?.work?.items?.find((item) => item.id === runID)
            ?.startedAt;
        work = {
          keys: [runID],
          fresh: false,
          shellsComplete: false,
          items: [{
            id: runID,
            kind: "execution",
            label: "Execution",
            title: entry.title,
            startedAt,
          }],
        };
      } else {
        work = {
          keys: [],
          fresh: false,
          shellsComplete: false,
          items: [],
        };
      }
    } else {
      const existing = entry.activity?.work ?? previous?.activity?.work;
      if (existing) {
        work = {
          ...existing,
          fresh: false,
          shellsComplete: false,
        };
      }
    }
    const errors = options?.errors;
    return projectV2Metadata(entry, previous, {
      authority: options?.authority,
      preserveStaleStatus: options?.preserveStaleStatus,
      includeEmptyCompletion: liveActivity || !!options?.withdrawCompletion,
      errors,
      errorMessage: errors && sessionErrorMessage(errors),
      terminal,
      completion: this.#completion.get(entry.id),
      work,
    });
  }
  async #hydrateSession(
    id: SessionID,
    signal: AbortSignal,
  ): Promise<SessionFact> {
    const nativeID = ids.decode(id);
    const generation = this.#generation;
    const raw = await this.#readSessionScalar(
      this.stream.readClient,
      nativeID,
      signal,
      "control",
    );
    signal.throwIfAborted();
    if (ids.encode(raw.id) !== id) {
      throw new HarnessError(
        "session",
        "Session metadata does not match the requested session.",
      );
    }
    let previous = this.#cache.row(id);
    let liveActivity = this.#activityCurrent;
    let activeRun: boolean | undefined;
    let busy: boolean;
    let authority: NativeMetadata["activityAuthority"] = "current";
    if (liveActivity) {
      activeRun = this.#running.has(nativeID);
      busy = activeRun || this.#shells.busy(nativeID);
    } else {
      try {
        const active = await this.stream.readClient.read(
          (api) => api.session.active({ signal }),
          signal,
          "control",
        );
        signal.throwIfAborted();
        previous = this.#cache.row(id);
        if (this.#activityCurrent) {
          liveActivity = true;
          activeRun = this.#running.has(nativeID);
          busy = activeRun || this.#shells.busy(nativeID);
        } else {
          activeRun = !!active[nativeID];
          busy = activeRun;
        }
      } catch (error) {
        signal.throwIfAborted();
        this.diagnostic(error);
        previous = this.#cache.row(id);
        if (this.#activityCurrent) {
          liveActivity = true;
          activeRun = this.#running.has(nativeID);
          busy = activeRun || this.#shells.busy(nativeID);
          authority = "current";
        } else {
          activeRun = undefined;
          busy = previous?.status === "busy" || previous?.status === "retry";
          authority = "stale";
        }
      }
    }
    const entry = this.#projectEntry(
      this.#metadata(raw, busy, liveActivity),
      {
        liveActivity,
        errors: this.#errors.snapshot(id),
        previous,
        authority,
        activeRun,
        activeStartedAt: millis(raw.time.busy) || undefined,
        preserveStaleStatus: true,
      },
    );
    const fact = reportedSession(entry);
    if (
      this.#run && generation === this.#generation &&
      this.#errors.accepts(id)
    ) {
      this.#observeSessionLocation(id, raw.location);
      this.#cache.remember(fact, entry);
      if (
        this.#activityCurrent && !this.#coverageReported.has(id) &&
        this.#reportStream
      ) {
        this.#reportPendingCoverage(id);
      }
    }
    return fact;
  }
  #upsert(
    entry: NativeMetadata,
    errors = this.#errors.snapshot(entry.id),
    options?: { withdrawCompletion?: boolean },
  ): void {
    if (!this.#run) return;
    const previous = this.#cache.row(entry.id);
    entry = this.#projectEntry(entry, {
      errors,
      previous,
      recordTerminal: true,
      withdrawCompletion: options?.withdrawCompletion,
    });
    const terminal = entry.activity;
    this.#publishMetadata(entry);
    // A session admitted after bootstrap joins its location's known request
    // coverage; bootstrap batches report theirs once the inventory commits.
    if (!this.#sessionBatch && !this.#coverageReported.has(entry.id)) {
      this.#reportPendingCoverage(entry.id);
    }
    if (
      entry.parentID && terminal?.terminal &&
      !deliveryCoversTerminal(
        entry.parentID,
        terminal,
        entry.activity?.delivered,
      ) &&
      (previous?.parentID !== entry.parentID ||
        previous?.activity?.terminal !== terminal.terminal ||
        previous?.activity?.runID !== terminal.runID)
    ) {
      this.#observeDelivery(entry.parentID);
    }
  }
  #publishMetadata(entry: NativeMetadata): void {
    if (!this.#run) return;
    const fact = reportedSession(entry);
    this.#cache.remember(fact, entry);
    if (this.#sessionBatch) this.#sessionBatch.push(fact);
    else if (this.#reportStream) {
      this.config.report.sessions({
        stream: this.#reportStream,
        upsert: [fact],
      });
    }
  }

  #publishSessionBatch(apply: () => void): void {
    const stream = this.#reportStream;
    if (!stream) return;
    const batch: SessionFact[] = this.#sessionBatch = [];
    try {
      apply();
    } finally {
      this.#sessionBatch = undefined;
    }
    if (batch.length && this.#reportStream === stream) {
      this.config.report.sessions({ stream, upsert: batch });
    }
  }
  #observeDelivery(
    parentID: string,
    witness?: DeliveryObservation["witness"],
    refresh = false,
    full = false,
  ): void {
    const signal = this.stream.readSignal;
    if (!signal || signal.aborted) return;
    const write = this.#deliveryObservations.remember({
      parentID: parentID as SessionID,
      ...(witness && { witness }),
      ...(refresh && { refresh: true as const }),
      ...(full && { full: true as const }),
    }, signal).catch((error) => {
      if (!signal.aborted) this.stream.reconnect(error);
    }).finally(() => this.#deliveryWrites.delete(write));
    this.#deliveryWrites.add(write);
  }
  #sessionErrors<T extends NativeSessionView>(value: T): T {
    const errorState = this.#errors.snapshot(value.id);
    return { ...value, errorState, error: sessionErrorMessage(errorState) };
  }
  async #action<T>(
    id: string,
    kind: NonNullable<ErrorObservation["operation"]> | "prompt",
    operation: ActionOperation | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const token = this.#errors.begin(
      id,
      kind === "prompt" ? undefined : kind,
      operation?.key?.key,
    );
    try {
      return await run();
    } catch (cause) {
      // The core's pre-POST consent/admission check retained custody and
      // deliberately performed no effect. It is not a native failure record.
      if (
        kind === "prompt" && cause instanceof OperationFailure &&
        isCorePromptPreflightCode(cause.code)
      ) throw cause;
      let error =
        cause instanceof HarnessError && cause.code === "authentication"
          ? new OperationFailure("rejected", cause.code, cause, cause.facts)
          : cause;
      let retainedFailure: PublicFailure | undefined;
      if (
        this.#errors.accepts(id) && !operation?.signal.aborted &&
        error instanceof OperationFailure &&
        (error.outcome === "rejected" ||
          error.outcome === "unknown" && error.facts?.status !== undefined)
      ) {
        const failure = {
          code: error.code,
          retry: error.outcome === "rejected"
            ? "new-intent" as const
            : "none" as const,
          diagnosticID: error.diagnosticID,
          facts: {
            ...error.facts,
            action: `session.${kind}`,
            origin: operation?.key?.origin,
            target: {
              sessionID: id,
              label: this.#cache.label(id),
            },
            outcome: error.outcome,
          },
        };
        const message = requestFailureRecord(id, failure);
        // Release the interactive turn while awaiting native I/O admission.
        const retained = this.transcript.failure(message, operation?.signal);
        await (operation?.wait ? operation.wait(retained) : retained);
        const part = message.parts[0];
        if (part.kind === "external") {
          retainedFailure = part.failure;
          error = new OperationFailure(error.outcome, error.code, error, {
            ...error.facts,
            record: retainedFailure?.facts?.record,
            origin: failure.facts.origin,
          });
        }
      }
      // An actual HTTP rejection has independent HTTP provenance, not an
      // invented native execution event. Its observation borrows the retained
      // record's diagnostic and facts so every origin has a displayed pointer.
      if (
        !operation?.signal.aborted && this.#run
      ) {
        let cause: unknown = error;
        const seen = new Set<unknown>();
        while (
          cause && typeof cause === "object" && !seen.has(cause) &&
          !(cause instanceof V2HttpFailure)
        ) {
          seen.add(cause);
          cause = Reflect.get(cause, "cause");
        }
        this.#errors.http(token, {
          ...(cause instanceof V2HttpFailure
            ? { ...cause.detail, status: cause.status }
            : {
              message: error instanceof Error ? error.message : String(error),
            }),
          ...(retainedFailure
            ? { failure: retainedFailure }
            : error instanceof OperationFailure
            ? {
              failure: {
                code: error.code,
                retry: error.outcome === "unknown"
                  ? "none" as const
                  : error.outcome === "unavailable"
                  ? "same-intent" as const
                  : "new-intent" as const,
                diagnosticID: error.diagnosticID,
              },
            }
            : {}),
        });
      }
      throw error;
    } finally {
      this.#errors.settled(token);
    }
  }
  #merge(row: NativeMetadata): void {
    const current = this.#cache.row(row.id);
    if (current && current.timeUpdated > row.timeUpdated) {
      row = {
        ...current,
        activity: {
          ...current.activity,
          ...latestTerminal(current.activity, row.activity),
          ...(row.activity?.delivered
            ? { delivered: row.activity.delivered }
            : {}),
        },
      };
    }
    const native = ids.decode(row.id);
    this.#upsert(
      {
        ...row,
        status: this.#activityCurrent
          ? (this.#running.has(native) || this.#shells.busy(native)
            ? "busy"
            : "idle")
          : current?.status ?? row.status,
        retry: current?.retry,
        attention: {
          ...(current?.attention ?? row.attention),
        },
        activityAuthority: this.#activityCurrent
          ? "current"
          : current?.activityAuthority ?? "unknown",
      },
      undefined,
    );
  }
  #execution(
    entry: NativeMetadata,
    ended?: number,
    _alreadyObserved = false,
  ): void {
    if (ended) {
      this.#finished.set(
        entry.id,
        latestTerminal(
          this.#finished.get(entry.id),
          { terminal: ended },
          entry.activity,
        ),
      );
    }
    this.#upsert(entry, undefined);
  }
  /** Check fresh native activity as well as admitted prompts and running tools. */
  async activeSessions(signal: AbortSignal): Promise<number> {
    const client = this.stream.client;
    const active = await client.read(
      (api) => api.session.active({ signal }),
      signal,
      "interactive",
    );
    return new Set([
      ...Object.keys(active),
      ...this.#shells.sessions(),
      ...[...this.#admissions.keys()].map(ids.decode),
      ...[...this.pending.routes()]
        .map((row) => row.sessionID).filter((id) => id !== "global"),
    ]).size;
  }

  #completion = new Map<
    string,
    NonNullable<NonNullable<NativeMetadata["activity"]>["completion"]>
  >();
  #completionReads = new Map<
    string,
    { terminal?: number; admission: boolean }
  >();
  #completionCandidates = new Map<string, number>();
  #admissions = new Map<string, Set<string>>();

  #hasNativeAdmission(id: string): boolean {
    return this.#completion.get(id)?.continuation?.includes(
      "native-admission",
    ) ===
      true;
  }

  #completionInput(
    id: string,
    pending: readonly string[] = [],
    nativeAdmission = this.#hasNativeAdmission(id),
    publish = true,
  ): void {
    this.#completionReads.delete(id);
    const continuation = nativeAdmission ? ["native-admission"] : [];
    const keys = [
      ...this.#admissions.get(id) ?? [],
      ...pending,
      ...continuation,
    ];
    if (keys.length) this.#completion.set(id, { pending: keys, continuation });
    else this.#completion.delete(id);
    const entry = publish && this.#cache.row(id);
    if (entry) this.#upsert(entry);
  }

  async #admit<T>(id: string, submit: () => Promise<T>): Promise<T> {
    const admissions = this.#admissions.get(id) ?? new Set<string>();
    const key = `start:${crypto.randomUUID()}`;
    admissions.add(key);
    this.#admissions.set(id, admissions);
    this.#completionInput(id);
    try {
      return await submit();
    } finally {
      admissions.delete(key);
      if (this.#admissions.get(id) === admissions) {
        if (!admissions.size) this.#admissions.delete(id);
        this.#completionInput(id);
        // Admission has reached the native inbox or failed. Read the native
        // handoff, never join the prompt receipt to a possibly old idle row.
        this.#confirmCompletion(
          id,
          this.stream.client,
          this.stream.client.signal,
        );
      }
    }
  }

  #confirmCompletion(id: string, client: V2Client, signal: AbortSignal): void {
    if (!this.#activityCurrent || signal.aborted) return;
    const entry = this.#cache.row(id), sid = ids.decode(id);
    const terminal = entry?.activity?.terminal;
    const canConfirmTerminal = Boolean(
      terminal &&
        this.#completionCandidates.get(id) === terminal &&
        entry?.activity?.outcome === "succeeded" &&
        this.#completion.get(id)?.confirmed !== terminal,
    );
    const hasAdmission = this.#hasNativeAdmission(id);
    if (
      this.#admissions.get(id)?.size ||
      this.#running.has(sid) || this.#shells.busy(sid) ||
      (!canConfirmTerminal && !hasAdmission)
    ) return;
    const existing = this.#completionReads.get(id);
    if (
      existing &&
      existing.terminal === terminal &&
      existing.admission === hasAdmission
    ) return;
    if (canConfirmTerminal) {
      this.#completionInput(id, ["native-confirmation"], hasAdmission);
    }
    // A previous terminal's wait can span the successor execution. Its
    // completion must neither suppress nor retire this terminal's proof.
    const read = { terminal, admission: hasAdmission };
    this.#completionReads.set(id, read);
    const current = () =>
      this.#completionReads.get(id) === read && !signal.aborted;
    void (async () => {
      // The coordinator owns the final drain, including late wakes. Jobs
      // remain on this roster through enqueue+wake, not just process exit.
      await client.settled(sid);
      if (!current()) return;
      const jobs = canConfirmTerminal
        ? await client.read(
          (api) => api.experimental.job.list({ sessionID: sid }, { signal }),
          signal,
          "background",
        )
        : [];
      if (!current()) return;
      const inbox = await this.transcript.reader.inbox(id, signal);
      if (!current()) return;
      const active = await client.read(
        (api) => api.session.active({ signal }),
        signal,
        "background",
      );
      if (!current()) return;
      const native = await client.read(
        (api) => api.session.get({ sessionID: sid }, { signal }),
        signal,
        "background",
      );
      const latest = this.#cache.row(id);
      if (
        !current() ||
        (canConfirmTerminal && latest?.activity?.terminal !== terminal)
      ) return;
      const hasActionableInbox = inbox.state === "available" &&
        inbox.items.some((item) => !isInertSyntheticInboxItem(item));
      // A durable job record can survive the execution that wrote it. It can
      // leave a result unconfirmed, but is not proof that the parent is active.
      const jobPending = jobs.map((job) => {
        const live = job.status === "running" &&
          (job.kind === "subagent"
            ? active[job.childSessionID] !== undefined
            : job.kind === "shell" &&
              this.#shells.keys(sid).includes(job.shellID));
        return live ? `result:${job.id}` : `unconfirmed-result:${job.id}`;
      });
      const next = settledCompletionState({
        active: Boolean(active[sid]),
        busyAfterTerminal: canConfirmTerminal && terminal !== undefined &&
          millis(native.time.busy) > terminal,
        terminal,
        nativeTerminal: metadata(native).activity?.terminal,
        outcome: latest?.activity?.outcome,
        canConfirmTerminal,
        inboxAvailable: inbox.state === "available",
        hasActionableInbox,
        jobPending,
      });
      if (next) this.#completion.set(id, next);
      else this.#completion.delete(id);
      if (latest) this.#upsert(latest);
    })().catch((error) => {
      if (!current()) return;
      if (
        hasAdmission && !canConfirmTerminal && isUnsupportedWaitError(error)
      ) {
        return;
      }
      this.#completionInput(id);
      if (!(error instanceof V2MissingSession)) this.diagnostic(error);
    }).finally(() => {
      if (this.#completionReads.get(id) === read) {
        this.#completionReads.delete(id);
      }
    });
  }
  async #deleted(
    id: string,
    metadata: NativeMetadata | undefined,
    generation: number,
  ): Promise<void> {
    if (generation !== this.#generation) return;
    const stream = this.#reportStream;
    const transcript = this.transcript.deleted(id);
    const history = this.#errors.remove(id);
    const native = ids.decode(id);
    this.#refresh?.forget(`session:${native}`);
    this.#metadataRefresh.delete(native);
    this.pending.retireSession(native);
    await Promise.all([history, transcript]);
    if (generation !== this.#generation) return;
    this.#shells.retire(ids.decode(id));
    this.#running.delete(ids.decode(id));
    this.#finished.delete(id);
    this.#workObserved.delete(ids.decode(id));
    this.#completion.delete(id);
    this.#completionReads.delete(id);
    this.#completionCandidates.delete(id);
    this.#admissions.delete(id);
    this.#lists.invalidate();
    this.#cache.remove(id);
    if (stream && stream === this.#reportStream) {
      this.config.report.sessions({
        stream,
        ...(metadata ? { upsert: [reportedSession(metadata)] } : {}),
        remove: [id as SessionID],
      });
    }
  }
  #metadata(
    raw: SessionFacts,
    busy: boolean,
    includeLiveActivity = this.#activityCurrent,
  ): NativeMetadata {
    if (includeLiveActivity) busy ||= this.#shells.busy(raw.id);
    const mapped = metadata(raw);
    return {
      ...mapped,
      status: busy ? "busy" : "idle",
      activityAuthority: includeLiveActivity ? "current" : "unknown",
      activity: {
        ...mapped.activity,
        // Omit work when !includeLiveActivity so Mode 3 falls back to previous.activity.work.
        ...(includeLiveActivity
          ? {
            work: {
              keys: [],
              fresh: false,
              items: this.#running.has(raw.id)
                ? [{
                  id: `execution:${this.#running.get(raw.id)}`,
                  kind: "execution",
                  label: "Execution",
                  title: mapped.title,
                  startedAt: millis(raw.time.busy) || undefined,
                }]
                : [],
            },
          }
          : {}),
      },
      ...(busy && this.#cache.retry(mapped.id)
        ? { retry: this.#cache.retry(mapped.id) }
        : {}),
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
        ...(!busy && raw.outcome === "failed"
          ? { error: "Execution failed." }
          : {}),
      },
    };
  }
  #pendingEvent(event: V2Event, sid: unknown, form: unknown): void {
    const kind = event.type.startsWith("permission.") ? "permission" : "form";
    const created = event.type === "permission.asked" ||
      event.type === "form.created";
    const settled = event.type === "permission.replied" ||
      event.type === "form.replied" || event.type === "form.cancelled";
    if (!created && !settled) return;
    const id = kind === "permission"
      ? event.data[created ? "id" : "requestID"]
      : created && form && typeof form === "object"
      ? Reflect.get(form, "id")
      : event.data.id;
    if (typeof id !== "string") return;
    const owner = typeof sid === "string" ? sid : undefined;
    if (settled) {
      this.pending.settle(kind, id, owner);
    } else if (owner && this.#acceptsPending(owner)) {
      const directory = event.location?.directory ??
        (owner !== "global"
          ? this.#cache.directory(ids.encode(owner))
          : undefined);
      const workspaceID = event.location?.workspaceID;
      const location = directory
        ? {
          directory,
          ...(typeof workspaceID === "string" ? { workspaceID } : {}),
        }
        : undefined;
      if (kind === "permission") {
        this.pending.acceptPermission(location, event.data);
      } else this.pending.acceptForm(location, form);
    }
  }
  #acceptsPending(owner: string): boolean {
    return owner === "global" || this.#errors.accepts(ids.encode(owner));
  }
  async #resync(
    client: V2Client,
    signal: AbortSignal,
    generation: number,
    reconnect = true,
  ): Promise<(current?: () => boolean) => Promise<void>> {
    this.phase?.("v2-resync-start");
    if (reconnect) {
      await this.#activityReview;
      await this.#refresh?.stop();
      signal.throwIfAborted();
      this.#metadataRefresh.clear();
      this.#activeRead = undefined;
      this.#refresh = new EventRefresh(
        signal,
        (error) => this.stream.reconnect(error),
      );
    }
    const changes = this.#inventoryChanges = new Map<
      string,
      PendingRoute | undefined
    >();
    const clearInventoryChanges = () => {
      if (this.#inventoryChanges === changes) {
        this.#inventoryChanges = undefined;
      }
    };
    const protectedRequests = (kind: PendingRoute["kind"]) =>
      new Set(
        [...changes.values()].filter((row) => row?.kind === kind).map((row) =>
          row!.id
        ),
      );
    try {
      const [active, locations] = await Promise.all([
        client.read(
          (api) => api.session.active({ signal }),
          signal,
          "activity",
        ),
        client.read(
          (api) => api.debug.location.list({ signal }),
          signal,
          "activity",
        ),
      ]);
      const previousShells = new Set(this.#shells.sessions());
      const shells = await this.#shells.snapshot(
        client,
        locations,
        signal,
        "activity",
      );
      const directories = new Set(
        locations.map((location) => location.directory),
      );
      let projects: LocalProjectsResult | undefined;
      try {
        projects = await this.#readProjectScope(signal, undefined, "activity");
      } catch (error) {
        signal.throwIfAborted();
        this.diagnostic(error);
      }
      this.phase?.("v2-projects-and-shells-read");
      const inventories: (() => void)[] = [];
      const coverage = new Set<string>();
      const errors = new Map<string, { code: string; message: string }>();
      const owners = new Set([
        ...Object.keys(active),
        ...this.#running.keys(),
        ...previousShells,
        ...shells.map((shell) => shell.sessionID),
        ...this.pending.unlocatedOwners(),
        ...[...this.pending.routes()]
          .filter((row) =>
            row.sessionID !== "global" && directories.has(row.directory)
          )
          .map((row) => row.sessionID),
        ...this.#retainedSessions.filter(ids.is).map((id) => ids.decode(id)),
      ]);
      await runBoundedConcurrency(
        locations,
        8,
        async (location) => {
          const readers = [
            [
              "permission",
              () =>
                client.read(
                  (api) =>
                    api.permission.request.list({ location }, { signal }),
                  signal,
                  "activity",
                ),
            ],
            [
              "form",
              () =>
                client.read(
                  (api) => api.form.list({ location }, { signal }),
                  signal,
                  "activity",
                ),
            ],
          ] as const;
          await Promise.all(
            readers.map(async ([kind, read]) => {
              try {
                const { data: rows } = await read();
                signal.throwIfAborted();
                coverage.add(JSON.stringify([kind, location.directory]));
                if (kind === "permission") {
                  const permissions = rows as Parameters<
                    V2Pending["replacePermissions"]
                  >[1];
                  inventories.push(() =>
                    this.pending.replacePermissions(
                      location,
                      permissions.filter((row) =>
                        this.#acceptsPending(row.sessionID)
                      ),
                      protectedRequests("permission"),
                    )
                  );
                } else {
                  const forms = rows as Parameters<
                    V2Pending["replaceForms"]
                  >[1];
                  inventories.push(() =>
                    this.pending.replaceForms(
                      location,
                      forms.filter((row) =>
                        this.#acceptsPending(row.sessionID)
                      ),
                      protectedRequests("form"),
                    )
                  );
                }
                for (const row of rows) {
                  if (
                    this.pending.settled(kind, row.id) ||
                    !this.#acceptsPending(row.sessionID)
                  ) continue;
                  if (row.sessionID !== "global") owners.add(row.sessionID);
                }
              } catch (error) {
                signal.throwIfAborted();
                this.diagnostic(error);
                errors.set(kind, {
                  code: `inventory.${kind}`,
                  message: kind === "permission"
                    ? "Could not refresh pending permissions."
                    : "Could not refresh pending forms.",
                });
              }
            }),
          );
        },
        signal,
      );
      // A live request can arrive while its directory's inventory is in flight.
      // Resolve those native owners before allowing the captured inventory to
      // decide absence. No per-event location read is needed on the stream path.
      for (const owner of this.pending.unlocatedOwners()) owners.add(owner);
      const cachedFacts = hydratedFacts(
        this.config.storage,
        sessionFactsSource(client.service),
      );
      const reader = this.config.reader;
      const sessions = await hydrateResyncOwners({
        initialOwners: owners,
        active,
        readWorkerFacts: reader
          ? async (encodedIDs, readSignal) => {
            const result = await awaitSignal(
              reader(
                { member: "sessions.facts", input: { ids: encodedIDs } },
                readSignal,
              ),
              readSignal,
            );
            return result.served
              ? result.value as WorkerSessionFactsBatch
              : undefined;
          }
          : undefined,
        readCached: (encodedID, readSignal) =>
          cachedFacts.read(encodedID, readSignal),
        readLive: (nativeID, readSignal) =>
          readSessionActivity(client, nativeID, readSignal, "activity"),
        signal,
        diagnostic: this.diagnostic,
      });
      signal.throwIfAborted();
      const activeSessionIDs = new Set([
        ...Object.entries(active)
          .filter(([, value]) => Boolean(value))
          .map(([sid]) => ids.encode(sid)),
        ...shells.map((shell) => ids.encode(shell.sessionID)),
      ]);
      const transcriptCommit = reconnect
        ? await this.transcript.resync(client, signal, activeSessionIDs)
        : undefined;
      this.phase?.("v2-owner-and-transcript-resync-read");
      return async (current = () => true) => {
        try {
          signal.throwIfAborted();
          if (!current()) return;
          this.#resyncHasProblem = false;
          this.#generation = generation;
          this.#reportStream ??= this.config.report.open({}).stream;
          const previousRunning = new Map(this.#running);
          const sessionByID = new Map(
            sessions.map((raw) => [raw.id, raw] as const),
          );
          for (const sid of [...this.#running.keys()]) {
            if (!active[sid] || !this.#errors.accepts(ids.encode(sid))) {
              this.#running.delete(sid);
            }
          }
          for (const sid of Object.keys(active)) {
            if (!active[sid] || !this.#errors.accepts(ids.encode(sid))) {
              continue;
            }
            this.#running.set(
              sid,
              millis(sessionByID.get(sid)?.time.busy) ||
                previousRunning.get(sid) || Date.now(),
            );
          }
          this.#shells.replace(shells);
          this.#activityCurrent = true;
          for (const raw of sessions) {
            if (this.#errors.accepts(ids.encode(raw.id))) {
              this.#observeSessionLocation(ids.encode(raw.id), raw.location);
            }
          }
          // An asynchronous inventory owns its captured absence, not newer live
          // requests. Explicit settlements retain the pending owner's tombstones.
          for (const row of changes.values()) {
            if (row) directories.add(row.directory);
          }
          clearInventoryChanges();
          const changedOwners = new Set(
            [...this.pending.routes()]
              .filter((row) => row.sessionID !== "global").map((row) =>
                ids.encode(row.sessionID)
              ),
          );
          this.pending.retainLocations(directories);
          this.pending.uncertain(
            protectedRequests("form"),
            protectedRequests("permission"),
          );
          for (const apply of inventories) apply();
          this.phase?.("v2-pending-locations-committed");
          this.#requestCoverage = coverage;
          if (reconnect) await transcriptCommit?.();
          this.phase?.("v2-transcript-resync-committed");
          if (projects) this.#reportProjects(projects);
          this.phase?.("v2-project-seeds-published");
          await applyStartupChunks(
            sessions,
            this.config.digest?.publishrows ?? 64,
            signal,
            (rows) =>
              this.#publishSessionBatch(() => {
                for (const raw of rows) {
                  if (!this.#errors.accepts(ids.encode(raw.id))) continue;
                  const previous = previousRunning.get(raw.id);
                  const busy = this.#running.has(raw.id);
                  const entry = this.#metadata(raw, busy);
                  const ended = previous !== undefined && !busy &&
                      millis(raw.time.idle) > previous
                    ? millis(raw.time.idle)
                    : undefined;
                  // Lost ownership with no newer terminal is just absence of evidence.
                  this.#execution(entry, ended);
                }
              }),
          );
          if (signal.aborted || generation !== this.#generation || !current()) {
            return;
          }
          const hydratedIDs = new Set(sessions.map((session) => session.id));
          const cachedBusy = [...this.#cache.entries()]
            .filter((entry) => entry.status !== "idle")
            .map((entry) => ids.decode(entry.id));
          for (
            const sid of new Set([
              ...Object.keys(active),
              ...previousRunning.keys(),
              ...this.#running.keys(),
              ...previousShells,
              ...this.#shells.sessions(),
              ...cachedBusy,
            ])
          ) {
            const qualified = ids.encode(sid);
            if (!this.#errors.accepts(qualified)) {
              this.#running.delete(sid);
              continue;
            }
            if (hydratedIDs.has(sid)) continue;
            const previous = this.#cache.row(qualified);
            if (previous) {
              const busy = this.#running.has(sid) || this.#shells.busy(sid);
              this.#upsert({
                ...previous,
                status: busy ? "busy" : "idle",
                ...(busy ? {} : { retry: undefined }),
                activityAuthority: "current",
              });
            }
          }
          // Request ownership still changes when its session metadata read is
          // unavailable or its native location disappears from the loaded inventory.
          for (const entry of this.#cache.entries()) {
            changedOwners.add(entry.id);
          }
          for (const id of changedOwners) this.#reportPendingCoverage(id);
          for (const error of errors.values()) {
            this.#resyncHasProblem = true;
            this.config.report.status({
              problem: {
                outcome: "unavailable",
                code: error.code,
                text: error.message,
              },
            });
          }
          if (!reconnect) this.phase?.("v2-inventory-idle");
        } finally {
          clearInventoryChanges();
        }
      };
    } catch (error) {
      clearInventoryChanges();
      throw error;
    }
  }
  #startupBudget() {
    return {
      maxRows: this.config.digest?.publishrows ?? 64,
      budgetMs: this.config.digest?.slicems ?? 8,
      cpu: this.config.digest?.cpu ?? 0.25,
    };
  }

  async #event(
    event: V2Event,
    client: V2Client,
    signal: AbortSignal,
    generation: number,
    _replay = false,
  ): Promise<void> {
    this.catalogs?.event(event);
    if (
      !signal.aborted && generation === this.#generation &&
      (event.type === "model.updated" || event.type === "provider.updated" ||
        event.type === "agent.updated" || event.type === "config.updated")
    ) this.providers.changed();
    if (
      event.type === "integration.updated" ||
      event.type === "credential.updated" ||
      event.type === "credential.switched" ||
      event.type === "mcp.status.changed"
    ) {
      if (!signal.aborted && generation === this.#generation) {
        this.providers.changed();
      }
      return;
    }
    if (event.type === "project.updated") {
      signal.throwIfAborted();
      if (generation !== this.#generation) return;
      const update = nativeProjectMetadata(event.data);
      const stream = this.#reportStream;
      if (!stream || !update) {
        this.#queueInventory(client, signal, generation);
        return;
      }
      if (this.#projectInventory.needsRefresh(update)) {
        const affected = affectedProjectDirectories(
          event.data,
          this.#projectInventory.directoriesFor(update.presentation.id),
        );
        if (affected.length) {
          this.#queueProjects(affected, signal, generation);
        } else {
          this.#queueInventory(client, signal, generation);
        }
        return;
      }
      if (this.#projectInventory.hasSingleOwner(update.presentation.id)) {
        this.config.report.projects({
          stream,
          upsert: [reportedProject(update)],
          origin: "event",
        });
      }
      return;
    }
    const changedID = typeof event.data.sessionID === "string"
      ? ids.encode(event.data.sessionID)
      : undefined;
    const pendingForm = event.data.form;
    const pendingSession = event.data.sessionID ??
      (pendingForm && typeof pendingForm === "object"
        ? Reflect.get(pendingForm, "sessionID")
        : undefined);
    const parked = event.type === "session.inbox.enqueued" &&
      isInertSyntheticInboxItem(event.data.item);
    if (
      changedID && generation === this.#generation && !parked &&
      /^session\.(inbox\.|execution\.started$|compaction\.started$|retry\.scheduled$)/
        .test(event.type)
    ) {
      const candidate = this.#completionCandidates.get(changedID);
      if (
        event.type === "session.execution.started" && candidate !== undefined &&
        (event.created === undefined || event.created >= candidate)
      ) {
        // A successor owns settlement from its start, including when its
        // interruption leaves the previous durable idle clock in place.
        this.#completionCandidates.delete(changedID);
      }
      // Delivery consumes the queued input, not its work. The start edge has
      // not yet joined native metadata and must not publish an idle gap.
      if (
        event.type !== "session.execution.started" &&
        (event.type !== "session.inbox.delivered" ||
          this.#running.has(ids.decode(changedID)) ||
          !this.#hasNativeAdmission(changedID))
      ) {
        this.#completionInput(
          changedID,
          [],
          event.type === "session.inbox.enqueued",
        );
      }
    }
    if (changedID && generation === this.#generation) {
      if (
        event.type === "session.inbox.delivered" &&
        typeof event.data.inboxID === "string"
      ) {
        this.#observeDelivery(changedID, { id: event.data.inboxID });
      }
      if (
        event.type === "session.tool.success" &&
        typeof event.data.assistantMessageID === "string" &&
        typeof event.data.id === "string"
      ) {
        const result = event.data.metadata as
          | Record<string, unknown>
          | undefined;
        if (
          result?.status === "completed" &&
          (typeof result.sessionID === "string" ||
            typeof result.sessionId === "string")
        ) {
          this.#observeDelivery(changedID, {
            id: event.data.assistantMessageID,
            call: event.data.id,
          });
        }
      }
      if (event.type.startsWith("session.revert.")) {
        this.#observeDelivery(changedID, undefined, true, true);
      }
      if (
        /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)
      ) {
        const parent = this.#cache.fact(changedID)?.parentID;
        if (parent) {
          this.#observeDelivery(parent, undefined, true);
          if (this.#completionCandidates.has(parent)) {
            this.#confirmCompletion(parent, client, signal);
          }
        }
      }
    }
    if (changedID && event.type === "session.deleted") {
      const previous = this.#cache.row(changedID);
      await this.#deleted(
        changedID,
        previous,
        generation,
      );
      // Population refresh belongs to the event stream, not the confirmed
      // mutation's receipt. A held read cannot delay deletion confirmation.
      if (previous && generation === this.#generation) {
        this.#queueProjects([previous.directory], signal, generation);
      }
      return;
    }
    if (
      event.type === "session.execution.failed" &&
      typeof event.data.sessionID === "string" &&
      !this.#errors.accepts(ids.encode(event.data.sessionID))
    ) return;
    if (/^(permission\.|form\.)/.test(event.type)) {
      this.#pendingEvent(event, pendingSession, pendingForm);
    }
    const executionFailure = await this.transcript.executionFailure(
      event,
      typeof event.data.sessionID === "string"
        ? this.#cache.label(ids.encode(event.data.sessionID))
        : undefined,
      signal,
    );
    signal.throwIfAborted();
    if (generation !== this.#generation) return;
    const requestOwner = changedID ??
      (typeof pendingSession === "string" && pendingSession !== "global"
        ? ids.encode(pendingSession)
        : undefined);
    if (/^(permission\.|form\.)/.test(event.type) && requestOwner) {
      const identity = String(
        event.data.requestID ?? event.data.id ??
          (event.data.form && typeof event.data.form === "object"
            ? Reflect.get(event.data.form, "id")
            : ""),
      );
      await this.#errors.retainHistory(
        requestOwner,
        `${event.type}:${identity}`,
        // Retain a delivered outcome even if its native position is no longer
        // available. The lookup borrows the current generation independently.
        () => this.transcript.event(event),
      );
      signal.throwIfAborted();
    } else await this.transcript.event(event, signal);
    const shell = this.#shells.event(event);
    if (shell) {
      this.#queueMetadata(
        { ...event, data: { ...event.data, sessionID: shell.sessionID } },
        client,
        signal,
        generation,
        executionFailure,
        sessionShellTerminal(event),
      );
      return;
    }
    if (isInventoryInvalidationEvent(event.type)) {
      this.#queueInventory(client, signal, generation);
      return;
    }
    const form = event.data.form;
    const sid = event.data.sessionID ??
      (form && typeof form === "object"
        ? Reflect.get(form, "sessionID")
        : undefined);
    if (/^(permission\.|form\.)/.test(event.type)) {
      return;
    }
    const jobSid = jobUpdatedSessionID(event);
    if (jobSid) {
      const id = ids.encode(jobSid);
      if (this.#completionCandidates.has(id)) {
        this.#confirmCompletion(id, client, signal);
      }
      return;
    }
    if (typeof sid !== "string" || sid === "global") return;
    if (
      event.type === "session.compaction.ended" &&
      this.#completionCandidates.has(ids.encode(sid))
    ) this.#confirmCompletion(ids.encode(sid), client, signal);
    const shellEnd = sessionShellTerminal(event);
    if (shellEnd) {
      this.#queueMetadata(
        event,
        client,
        signal,
        generation,
        undefined,
        shellEnd,
      );
      return;
    }
    if (
      event.type === "session.step.started" ||
      (/^message\./.test(event.type) &&
        event.data.type !== "idle" &&
        !NON_WORK_SWITCH_TYPES.includes(String(event.data.type ?? "")))
    ) {
      this.#workObserved.add(sid);
    }
    if (!parked && /^session\.inbox\./.test(event.type)) {
      this.#confirmCompletion(ids.encode(sid), client, signal);
    }
    if (
      !/^session\.execution\./.test(event.type) &&
      !/^session\.(created|forked|renamed|moved|metadata\.updated|archived|unarchived|deleted|retry\.scheduled|step\.started)$/
        .test(event.type)
    ) return;
    this.#lists.invalidate();
    this.#queueMetadata(event, client, signal, generation, executionFailure);
  }
  #queueProjects(
    directories: readonly string[],
    signal: AbortSignal,
    generation: number,
  ): void {
    for (const directory of new Set(directories)) {
      this.#refresh?.request(`project:${directory}`, async (current) => {
        let result: LocalProjectsResult;
        try {
          result = await this.#readProjectScope(signal, directory);
        } catch (error) {
          signal.throwIfAborted();
          this.diagnostic(error);
          return;
        }
        if (current() && generation === this.#generation) {
          this.#reportProjects(result, directory);
        }
      });
    }
  }
  #queueInventory(
    client: V2Client,
    signal: AbortSignal,
    generation: number,
  ): void {
    this.#refresh?.request("inventory", async () => {
      const active = () => !signal.aborted && generation === this.#generation;
      const commit = await this.#resync(client, signal, generation, false);
      await commit(active);
    });
  }
  #queueMetadata(
    event: V2Event,
    client: V2Client,
    signal: AbortSignal,
    generation: number,
    failure?: PublicFailure,
    shellEnd?: number,
  ): void {
    const sid = event.data.sessionID as string;
    const previous = this.#metadataRefresh.get(sid);
    const execution = /^session\.execution\./.test(event.type);
    const terminalExec = /^session\.execution\.(succeeded|failed|interrupted)$/
      .test(event.type);
    if (execution) this.#executionRevision++;
    const value: MetadataRefresh = {
      ...previous,
      event,
      terminalExecution: terminalExec ? event : previous?.terminalExecution,
      terminalFailure: terminalExec ? failure : previous?.terminalFailure,
      executionStarted: event.type === "session.execution.started" ||
        previous?.executionStarted,
      ...(execution ? { execution: event, failure } : {}),
      ...(/^session\.(execution\.|step\.started|retry\.scheduled)/.test(
          event.type,
        )
        ? { retry: event }
        : {}),
      ...(shellEnd ? { shellEnd } : {}),
      projects: previous?.projects ||
        /^session\.(created|forked|moved)$/.test(event.type),
    };
    this.#metadataRefresh.set(sid, value);
    this.#refresh?.request(`session:${sid}`, async (current) => {
      try {
        await this.#refreshMetadata(value, client, signal, generation, current);
      } catch (error) {
        if (!(error instanceof V2MissingSession)) throw error;
      } finally {
        if (this.#metadataRefresh.get(sid) === value) {
          this.#metadataRefresh.delete(sid);
        }
      }
    });
  }
  #readActive(
    client: V2Client,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (this.#activeRead?.revision !== this.#executionRevision) {
      this.#activeRead = {
        revision: this.#executionRevision,
        value: client.read(
          (api) => api.session.active({ signal }),
          signal,
          // The roster must not hold the control permit used by cold reads
          // or Send, and optional history must not hold the event path.
          "activity",
        ),
      };
    }
    return this.#activeRead.value;
  }
  async #reviewActivity(
    client: V2Client,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    try {
      const revision = this.#executionRevision;
      const running = [...this.#running];
      const completionBefore = new Map(
        running.map(([sid]) => {
          const id = ids.encode(sid);
          return [id, this.#completion.get(id)] as const;
        }),
      );
      const active = running.length
        ? await client.read(
          (api) => api.session.active({ signal }),
          signal,
          "activity",
        )
        : {};
      if (!current()) return;
      const prunedFallback = new Set<string>();
      const prunedIdle = new Set<string>();
      if (revision === this.#executionRevision) {
        for (const [sid, run] of running) {
          // A later stream edge can own a successor even if the captured roster
          // was empty. The next review can qualify that successor instead.
          if (
            active[sid] || revision !== this.#executionRevision ||
            this.#running.get(sid) !== run
          ) continue;
          const id = ids.encode(sid);
          let raw: SessionFacts | undefined;
          try {
            const fetched = await client.read(
              (api) => api.session.get({ sessionID: sid }, { signal }),
              signal,
              "activity",
            );
            raw = needsQualifyingIdleCheck(
                fetched,
                this.#finished.get(id),
                this.#workObserved.has(sid),
              )
              ? await withSessionActivity(client, fetched, signal, "activity")
              : fetched;
          } catch (error) {
            if (!(error instanceof V2MissingSession)) this.diagnostic(error);
          }
          if (!current()) return;
          if (
            revision !== this.#executionRevision ||
            this.#running.get(sid) !== run ||
            (raw && millis(raw.time.busy) > run &&
              millis(raw.time.busy) > millis(raw.time.idle))
          ) continue;
          const entry = raw && this.#metadata(raw, false);
          this.#running.delete(sid);
          prunedIdle.add(sid);
          const completion = this.#completion.get(id);
          if (
            completion &&
            completion === completionBefore.get(id) &&
            (completion.continuation?.length ||
              completion.pending.some((key) =>
                key === "native-admission" || key === "native-start"
              ))
          ) {
            const cleared = clearStaleContinuationCompletion(completion);
            if (cleared) this.#completion.set(id, cleared);
            else this.#completion.delete(id);
          }
          if (entry) this.#execution(entry);
          else prunedFallback.add(sid);
        }
      }
      const shellOwners = await this.#shells.reconcile(
        client,
        signal,
        current,
        "activity",
        {
          probe: this.#shellProbe,
          service: client.service,
          sessionRunning: (sid) => this.#running.has(sid),
        },
      );
      if (!current()) return;
      for (const sid of prunedFallback) shellOwners.add(sid);
      for (const sid of shellOwners) {
        const entry = this.#cache.row(ids.encode(sid));
        if (!entry) continue;
        const busy = this.#running.has(sid) || this.#shells.busy(sid);
        this.#upsert({
          ...entry,
          status: busy ? entry.status === "retry" ? "retry" : "busy" : "idle",
          retry: busy ? entry.retry : undefined,
        });
        if (!busy) this.#confirmCompletion(ids.encode(sid), client, signal);
      }
      for (const sid of prunedIdle) {
        if (
          !shellOwners.has(sid) && !this.#running.has(sid) &&
          !this.#shells.busy(sid)
        ) this.#confirmCompletion(ids.encode(sid), client, signal);
      }
    } catch (error) {
      if (current()) this.diagnostic(error);
    }
  }
  async #refreshMetadata(
    value: MetadataRefresh,
    client: V2Client,
    signal: AbortSignal,
    generation: number,
    current: () => boolean,
    proven?: SessionFacts,
  ): Promise<void> {
    const event = value.execution ?? value.event;
    const sid = event.data.sessionID as string;
    const previousRun = this.#running.get(sid);
    const executionFailure = value.failure;
    const previous = this.#cache.row(ids.encode(sid));
    let raw: SessionFacts = proven ?? await client.read(
      (api) => api.session.get({ sessionID: sid }, { signal }),
      signal,
      sessionReadLane("metadata"),
    );
    signal.throwIfAborted();
    const live = () =>
      !signal.aborted &&
      generation === this.#generation && current();
    if (!live()) return;
    const prevTerminal = previous?.activity ??
      this.#finished.get(ids.encode(sid));
    if (
      !proven &&
      needsQualifyingIdleCheck(raw, prevTerminal, this.#workObserved.has(sid))
    ) {
      raw = await withSessionActivity(
        client,
        raw,
        signal,
        sessionReadLane("metadata"),
      );
      signal.throwIfAborted();
      if (!live()) return;
    }
    if (
      value.terminalExecution ||
      /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)
    ) {
      this.#workObserved.delete(sid);
    }
    // Buffered events and metadata clocks are not process ownership. Read the
    // same native owner used at bootstrap, then admit the metadata before the
    // synchronous activity and ancestry mutations below.
    const running = /^session\.execution\./.test(event.type)
      ? await this.#readActive(client, signal)
      : undefined;
    signal.throwIfAborted();
    if (!live()) return;
    this.#errors.register(ids.encode(sid));
    if (running) {
      const terminalEvent =
        /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type);
      const newer = millis(raw.time.busy) >
        Math.max(event.created ?? 0, millis(raw.time.idle));
      if (running[sid] && (!terminalEvent || newer)) {
        this.#running.set(
          sid,
          millis(raw.time.busy) || previousRun || event.created || Date.now(),
        );
      } else this.#running.delete(sid);
    }
    if (
      event.type === "session.execution.started" && this.#running.has(sid) &&
      this.#errors.snapshot(ids.encode(sid)).observations.length
    ) this.#errors.clear(ids.encode(sid));
    // Native shutdown deliberately does not advance idle. Its interrupted event
    // is continuity loss, not a finish; only the durable outcome/idle pair counts.
    const ended = metadata(raw).activity?.terminal;
    const activityEvent = /^(session\.(execution\.|step\.|shell\.)|shell\.)/
      .test(
        value.event.type,
      );
    const entry = this.#metadata({
      ...raw,
      activity: Math.max(
        previous?.timeUpdated ?? 0,
        activityEvent ? value.event.created ?? 0 : 0,
      ),
      terminal: value.shellEnd ?? raw.terminal,
    }, this.#running.has(sid));
    if (
      previous?.activity?.terminal === entry.activity?.terminal &&
      previous?.activity?.outcome === entry.activity?.outcome
    ) {
      entry.activity = {
        ...entry.activity,
        ...(previous?.activity?.terminalFailure
          ? { terminalFailure: previous.activity.terminalFailure }
          : {}),
        ...(previous?.activity?.terminalOrigin
          ? { terminalOrigin: previous.activity.terminalOrigin }
          : {}),
      };
    }
    if (
      !entry.parentID && value.shellEnd &&
      entry.activity?.terminal === value.shellEnd
    ) {
      entry.activity = { ...entry.activity, terminalOrigin: "live" };
    }
    const liveTerminalEvent = value.terminalExecution ??
      (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)
        ? event
        : undefined);
    const liveTerminalFailure = value.terminalExecution
      ? value.terminalFailure
      : executionFailure;
    if (
      liveTerminalEvent &&
      liveTerminalEvent.data.reason !== "shutdown" &&
      (liveTerminalEvent.created === undefined ||
        liveTerminalEvent.created === ended) &&
      liveTerminalEvent.type ===
        `session.execution.${entry.activity?.outcome}` &&
      entry.activity?.terminal === ended && ended
    ) {
      entry.activity = {
        ...entry.activity,
        terminalOrigin: "live",
        ...(entry.parentID && liveTerminalEvent.id?.startsWith("evt_")
          ? { runID: liveTerminalEvent.id.replace(/^evt_/, "msg_") }
          : {}),
        ...(liveTerminalFailure
          ? { terminalFailure: liveTerminalFailure }
          : {}),
      };
      if (
        entry.activity.outcome === "succeeded" &&
        millis(raw.time.busy) <= ended && !this.#running.has(sid)
      ) {
        this.#completionCandidates.set(entry.id, ended);
      }
    }
    if (
      value.retry && value.retry.type !== "session.retry.scheduled"
    ) delete entry.retry;
    if (
      value.retry?.type === "session.retry.scheduled" &&
      Number.isSafeInteger(value.retry.data.attempt) &&
      typeof value.retry.data.at === "number"
    ) {
      entry.retry = {
        attempt: Number(value.retry.data.attempt),
        message: errorText(value.retry.data.error),
        next: value.retry.data.at,
      };
    }
    if (
      event.type === "session.execution.failed" && !this.#running.has(sid) &&
      (event.created === undefined || event.created === ended) &&
      raw.outcome === "failed"
    ) {
      const error = event.data.error;
      this.#errors.native(ids.encode(sid), {
        ...(executionFailure ? { failure: executionFailure } : {}),
        message: executionFailure?.facts?.reason ??
          (error && typeof error === "object" &&
              typeof Reflect.get(error, "message") === "string"
            ? String(Reflect.get(error, "message"))
            : "Execution failed."),
      }, event.id);
    }
    if (
      event.type === "session.execution.interrupted" &&
      event.data.reason !== "shutdown" && !this.#running.has(sid) &&
      (event.created === undefined || event.created === ended) &&
      raw.outcome === "interrupted"
    ) {
      this.#errors.native(ids.encode(sid), {
        message: "Execution interrupted.",
        kind: "MessageAbortedError",
      }, event.id);
    }
    if (event.type === "session.execution.started" || value.executionStarted) {
      // Hand off to the generation-fenced execution projection in one upsert.
      this.#completionInput(entry.id, [], false, false);
    }
    this.#execution(
      entry,
      ended ?? (entry.parentID ? undefined : value.shellEnd),
      previousRun !== undefined && event.type !== "session.execution.started" &&
        this.#cache.row(entry.id)?.status === "idle",
    );
    if (!live()) return;
    this.#confirmCompletion(entry.id, client, signal);
    if (value.projects) {
      this.#queueProjects(
        [raw.location.directory, ...(previous ? [previous.directory] : [])],
        signal,
        generation,
      );
    }
  }
}
