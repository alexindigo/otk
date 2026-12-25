// SPDX-License-Identifier: LGPL-3.0-only
import { contractProjectEditor, projectEditor } from "./project-edit.ts";
import { nativeProjectMetadata } from "./project-presentation.ts";
import { reviewActivity } from "./activity-review.ts";
import {
  type DeliveryObservation,
  DeliveryObservations,
} from "./delivery-observations.ts";
import { latestTerminal, type TerminalEvidence } from "./terminal-evidence.ts";
import type {
  NativeRevertInfo,
  NativeSessionMetadata as IndexEntry,
} from "./session-metadata.ts";
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  Files,
  ImagesCapability,
  MessageFact,
  MessageReads,
  NativeProjectListResult,
  Operation,
  PermissionsCapability,
  ProjectsNativeCapability,
  QuestionsCapability,
  RetireResult,
  SessionFact,
  SessionFailureFact,
  SessionID,
  SessionReads,
  SessionsCreateCapability,
  SessionsLiveCapability,
  SessionsLiveInput,
  SessionsLiveOutcomesResult,
  SourceCapability,
  StartInput,
  StartResult,
  StopResult,
  StreamID,
  TodoFact,
  TranscriptAppend,
  UsageCapability,
} from "@otk/contract";
import { harnessDb, type OpencodeV1AdapterConfig } from "./config.ts";
import { indexBackground } from "./digest.ts";
import { readNativeScalars } from "./native-scalars.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { nativeDiff } from "./native-diff.ts";
import {
  errorMessage,
  NativeError as HarnessError,
  NativeOperationFailure as OperationFailure,
} from "./native-failures.ts";
import {
  Client,
  HttpFailure,
  type NativeOperation,
  NativeRequestFailure,
} from "./client.ts";
import {
  type ErrorRequest,
  sessionErrorMessage,
  SessionErrors,
} from "./errors.ts";
import { FailureAttempts } from "./failure-attempts.ts";
import { BootstrapDb } from "./db.ts";
import { terminalFacts, terminalToken } from "./db-hints.ts";
import { History } from "./history.ts";
import type { NativeReadPriority } from "./readiness.ts";
import { readV1ImageAttachment } from "./task-images.ts";
import { consumeEvents } from "./events.ts";
import {
  assistantSettled,
  deriveMessage,
  isAssistantTerminal,
  mapDiffs,
  mapIndex,
  mapMessage,
  mapPart,
  mapSession,
  mapStreamingShell,
} from "./map.ts";
import { MessageClocks } from "./message-clocks.ts";
import {
  eventRecord,
  isPromptPart,
  parseSourceRef,
  RecordProjection,
  recordReference,
  sourceAt,
  sourceFailure,
} from "./records.ts";
import { V1RecordRetention } from "./record-retention.ts";
import { requestFailureRecord } from "./request-failure.ts";
import { SelectionIntents } from "./selection-intent.ts";
import { ReplyOutput } from "./reply-output.ts";
import { mapPermission } from "./map.ts";
import type {
  Envelope,
  Info,
  RawDiff,
  RawPart,
  RawPermission,
  RawQuestion,
  Session,
} from "./types.ts";
import { Backoff, Watchdog, type WatchdogTimers } from "./watchdog.ts";
import { prompt, v1PromptDelivery } from "./prompt.ts";
import { readPrefetchedPage } from "./message-prefetch.ts";
import { files } from "./files.ts";
import { mapQuestion, questions } from "./questions.ts";
import { type SessionListReader, sessionReads } from "./sessions.ts";
import { agents } from "./agents.ts";
import { modelCatalogOrigin, models } from "./models.ts";
import { readUsage } from "./usage.ts";
import { resources } from "./resources.ts";
import { commands } from "./commands.ts";
import { type Launch, shell } from "./shell.ts";
import { type PendingPermission, permissions } from "./permissions.ts";
import { restore, revert } from "./revert.ts";
import { BoundaryIdle } from "./boundary-idle.ts";
import { historyEntry } from "./history.ts";
import { sessionActions } from "./session-actions.ts";
import { sessionCreation } from "./session-creation.ts";
import { sessionDirectory } from "./directory.ts";
import { Messages } from "./messages.ts";
import { readLocalProjects } from "./local-projects.ts";
import { connectionPublication } from "./publication.ts";
import { historyEntryFact } from "./history-mapping.ts";
import { NativeTextReports } from "./transcript-reports.ts";
import {
  messageChange,
  partChange,
  transcriptMessageFact,
  transcriptPartFact,
} from "./transcript-facts.ts";
import { partClocks, questionStep } from "./turn-timing.ts";
import {
  permissionFact,
  projectFacts,
  questionFact,
  sessionFact,
} from "./report-facts.ts";
import { V1SessionCache } from "./session-cache.ts";
import { hydratedFacts } from "./hydrated-facts.ts";
import { MESSAGE_PAGE_SIZE, Transcript } from "./transcript.ts";
import { catalogEventTypes, DirectoryCatalogs } from "./catalogs.ts";
import { CatalogExecutor } from "./catalog-executor.ts";
import { contractReads, directoryCatalog } from "./contract-reads.ts";
import { contractActions, type NativePorts } from "./contract-actions.ts";
import { type PendingQuestion, PendingQuestions } from "./pending-questions.ts";
import type { PermissionRequest, QuestionRequest } from "./pending-facts.ts";
const BOOTSTRAP_EVENT_LIMIT = 128;
const BOOTSTRAP_TEXT_BUDGET = 4 * 1024 * 1024;
type ObservedExecution = { key: string; generation: number; startedAt: number };
type Publication = ReturnType<typeof connectionPublication>;
type DiagnosticSink = (
  level: "warn" | "info" | "debug",
  message: string,
  cause?: unknown,
) => void;
const contentEvents = new Set([
  ...catalogEventTypes,
  "session.created",
  "session.updated",
  "session.deleted",
  "session.status",
  "session.idle",
  "session.error",
  "server.instance.disposed",
  "permission.asked",
  "permission.replied",
  "question.asked",
  "question.replied",
  "question.rejected",
  "message.updated",
  "message.removed",
  "message.part.updated",
  "message.part.delta",
  "message.part.removed",
  "todo.updated",
  "session.diff",
]);
export class OpencodeV1Adapter implements Adapter {
  #retention = new V1RecordRetention(() => this.cfg.context?.storage);
  #failureAttempts = new FailureAttempts();
  #failureTurns = new Map<
    string,
    {
      candidate?: string;
      prompt?: string;
      created?: number;
      retryRecord?: string;
    }
  >();
  readonly sessions: SessionReads;
  readonly creation: SessionsCreateCapability;
  readonly source: SourceCapability;
  readonly usage: UsageCapability;
  readonly images?: ImagesCapability;
  readonly permissions: PermissionsCapability;
  readonly questions: QuestionsCapability;
  readonly #nativeActions: NativePorts;
  readonly projectEditor: ProjectsNativeCapability;
  readonly messages: MessageReads = {
    list: async ({ id, before }, { signal }) => {
      await this.#errors.retryHistory(id);
      return await this.#transcript.readPageFacts(id, before, signal);
    },
    get: async ({ id, messageID }, { signal }) => ({
      message: await this.readReportedMessage(id, messageID, signal),
    }),
    scalars: (input, { signal }) =>
      this.#transcript.readPageScalars(input, signal),
  };
  readonly capabilities: AdapterCapabilities;
  readonly #warmSelectedModels?: (
    id: string,
    directory: string,
  ) => (() => void) | undefined;
  readonly client: Client;
  #sink!: Publication;
  readonly #replyOutput = new ReplyOutput();
  #textReports = new NativeTextReports((session, facts) => {
    this.#sink?.transcript(session, facts);
  });
  readonly #viewers = new Set<string>();
  #files?: Files;
  readonly #unknownAppendBase = new Set<string>();
  readonly #modelLeases = new Map<string, () => void>();
  readonly #held = new Map<string, object>();
  #cutLive?: (id: string, owner: object) => Promise<void>;
  readonly live: SessionsLiveCapability = {
    retainedInventory: true,
    hold: ({ ids: wanted }, { signal }) => {
      if (signal.aborted) return Promise.reject(signal.reason);
      for (const id of wanted) ids.decode(id);
      const pending: Promise<void>[] = [];
      for (const id of wanted) {
        if (this.#held.has(id)) continue;
        const owner = {};
        this.#held.set(id, owner);
        this.#viewers.add(id);
        const cut = this.#cutLive?.(id, owner);
        if (cut) pending.push(cut);
      }
      return Promise.all(pending).then(function finishHold() {
        signal.throwIfAborted();
        return {};
      });
    },
    release: ({ ids: released }, { signal }) => {
      signal.throwIfAborted();
      for (const id of released) ids.decode(id);
      for (const id of released) {
        if (!this.#held.delete(id)) continue;
        this.#releaseView(id);
      }
      return Promise.resolve({});
    },
    outcomes: (input, call) => this.liveOutcomes(input, call),
  };
  async start(
    { environment, retainedSessions }: StartInput,
    { signal }: Call,
  ): Promise<StartResult> {
    signal.throwIfAborted();
    if (this.#run || this.#stopping) {
      throw new HarnessError("started", "Harness is already started");
    }
    const opening = this.#start(retainedSessions, environment.facets.files);
    const stop = this.#stop.bind(this);
    let closing: Promise<void> | undefined;
    function abortOpening() {
      closing ??= stop();
      // The start call joins cleanup below even if opening rejects first.
      void closing.catch(function joinAtStart() {});
    }
    signal.addEventListener("abort", abortOpening, { once: true });
    if (signal.aborted) abortOpening();
    try {
      await opening;
      signal.throwIfAborted();
      return {};
    } catch (error) {
      await (closing ?? stop());
      throw error;
    } finally {
      signal.removeEventListener("abort", abortOpening);
    }
  }

  async stop(): Promise<StopResult> {
    await this.#stop();
    return {};
  }

  async retire(): Promise<RetireResult> {
    await this.#stop();
    return {};
  }

  #contractCapabilities(
    reads: ReturnType<typeof contractReads>,
  ): AdapterCapabilities {
    return {
      "index.background": indexBackground({
        harness: this.cfg.harness,
        index: this.cfg.index,
        attachments: this.cfg.attachments,
      }),
      ...reads,
      "catalogs.directory": directoryCatalog(this.catalogs, () => {
        if (!this.#stopped) {
          this.cfg.report.status({ changed: ["catalogs.directory"] });
        }
      }),
      ...contractActions(this.#nativeActions),
      "sessions.live": this.live,
      "sessions.create": this.creation,
      "messages.snapshot": {
        snapshot: ({ id, before, scope }, { signal }) =>
          this.#transcript.readSnapshotFacts(id, before, scope, signal),
        metadata: ({ id }, { signal }) =>
          this.#transcript.readSnapshotMetadata(id, signal),
      },
      "projects.native": {
        ...this.projectEditor,
        list: (_input, { signal }) => this.readProjects(signal),
      },
      source: this.source,
      usage: this.usage,
      images: this.images,
      permissions: this.permissions,
      questions: this.questions,
      ...(this.#warmSelectedModels && {
        "models.warm": {
          warm: ({ id, workspace }, { signal }) => {
            signal.throwIfAborted();
            if (workspace.kind !== "directory" || !workspace.path) {
              throw new HarnessError(
                "params",
                "A native directory is required",
              );
            }
            const leaseID = crypto.randomUUID();
            const release = this.#warmSelectedModels?.(id, workspace.path);
            if (release) this.#modelLeases.set(leaseID, release);
            return Promise.resolve({ leaseID });
          },
          release: ({ leaseID }) => {
            const release = this.#modelLeases.get(leaseID);
            this.#modelLeases.delete(leaseID);
            release?.();
            return Promise.resolve({});
          },
        },
      }),
    };
  }
  readonly #cache = new V1SessionCache();
  #stream?: StreamID;
  #permissions = new Map<string, PendingPermission>();
  #questions: PendingQuestions;
  readonly catalogs: DirectoryCatalogs;
  readonly #catalogExecutor: CatalogExecutor;
  #clocks: MessageClocks;
  #selectionIntents = new SelectionIntents();
  #revertReads = new Map<string, AbortController>();
  #revertRecords = new Map<string, {
    boundaryID: string;
    record: Promise<NativeRevertInfo>;
  }>();
  get #stopped(): boolean {
    return !this.#run || this.#run.controller.signal.aborted;
  }
  #commands = new Map<
    AbortController,
    { sessionID: string; task: Promise<void> }
  >();
  #errors = new SessionErrors(
    (id, state) => this.#publishErrors(id, state),
    (id) =>
      !this.#stopped &&
      (!!this.#cache.row(id) || this.#viewers.has(id)),
    (id) =>
      this.#stopped ? undefined : this.#cache.row(id)?.attention.errorState,
  );
  #controller?: AbortController;
  #inventoryReferences: readonly SessionID[] = [];
  #run?: { controller: AbortController; task: Promise<void> };
  #stopping?: Promise<void>;
  #watchdogTimers?: WatchdogTimers;
  #db: BootstrapDb;
  #history: History;
  #messages: Messages;
  #transcript: Transcript;
  #records: RecordProjection;
  #reverts = new Map<string, string>();
  #connection = 0;
  #readerConnection = 0;
  #retired = new Set<string>();
  #hydrated = new Set<string>();
  #routingSample?: Pick<Session, "id" | "directory">;
  #ignoredEvents = new Map<string, number>();
  get ignoredEvents(): ReadonlyMap<string, number> {
    return new Map(this.#ignoredEvents);
  }
  #ignored(type: string): void {
    const count = this.#ignoredEvents.get(type) ?? 0;
    this.#ignoredEvents.set(type, count + 1);
    if (!count) this.diagnostic("debug", `harness event ignored: ${type}`);
  }
  constructor(
    readonly cfg: OpencodeV1AdapterConfig,
    fetcher = fetch,
    readonly diagnostic: DiagnosticSink = () => {},
    watchdogTimers?: WatchdogTimers,
  ) {
    this.#watchdogTimers = watchdogTimers;
    this.#records = new RecordProjection(cfg.messages);
    this.client = new Client(
      cfg.harness,
      fetcher,
      undefined,
      (signal, lane) => this.#catalogExecutor.admission(signal, lane),
    );
    this.#questions = new PendingQuestions(
      cfg.catalogs.pending,
      (before, after) => {
        const old = before?.request.sessionID, next = after?.request.sessionID;
        if (old && old !== next) {
          this.#sink?.requests(old, {
            view: "question",
            remove: [before!.request.id],
          });
        }
        if (after) {
          this.#sink?.requests(after.request.sessionID, {
            upsert: [questionFact(after.request, after.fresh)],
          });
        }
        for (
          const directory of new Set([before?.directory, after?.directory])
        ) {
          if (directory) {
            this.catalogs.update(
              directory,
              "questions",
              this.#questions.directory(directory),
            );
          }
        }
      },
      // Startup inventory, a demand-driven inventory read and live asks all
      // admit through this owner, so a later outcome keeps the request facts.
      (request) =>
        void this.#errors.retainHistory(
          request.sessionID,
          `question.observe:${request.id}`,
          () =>
            this.#retention.retainObservation(
              request.sessionID,
              `question:${request.id}`,
              { ...request },
              Date.now(),
            ),
        ).catch((error) =>
          this.diagnostic("warn", "pending question history", error)
        ),
    );
    const executor = this.#catalogExecutor = new CatalogExecutor(
      cfg,
      cfg.digest,
      cfg.catalogs.concurrency,
      cfg.catalogs.statconcurrency,
      fetcher,
      (id) => this.#directory(id),
      (id, message, directory) => this.#db.messageClock(id, message, directory),
      () => this.#files,
    );
    this.#clocks = new MessageClocks(
      executor.clock.bind(executor),
      cfg.messages.recoverypending,
      (id) => {
        if (!this.#stopped && this.#viewers.has(id)) {
          this.#sink.transcript(id, { metadataIncomplete: true });
        }
      },
      (error) => this.diagnostic("warn", "message clock", error),
    );
    this.catalogs = new DirectoryCatalogs(executor, {
      pending: cfg.catalogs.pending,
      requestms: cfg.harness.requestms,
      questions: this.#questions,
      watchFiles: true,
      diagnostic: (error) =>
        this.diagnostic("warn", "directory catalog", error),
    });
    const context = cfg.context;
    if (context) {
      this.catalogs.bindSnapshots({
        read(directory, kind) {
          return context.catalogSnapshots?.read({ directory, kind });
        },
        save(directory, kind, value) {
          context.catalogSnapshots?.save({ directory, kind, value });
        },
      });
    }
    if (modelCatalogOrigin(cfg.harness)) {
      this.#warmSelectedModels = function warmSelectedModels(
        this: OpencodeV1Adapter,
        id: string,
        directory: string,
      ) {
        // The shared index can store other providers' qualified IDs.
        if (!ids.owns(id) || this.#stopped) return;
        return this.catalogs.warmModels(directory);
      }.bind(this);
    }
    this.#db = new BootstrapDb(harnessDb(cfg), this.diagnostic, {
      deferOpen: true,
    });
    this.#history = new History(executor, cfg.attachments, this.diagnostic);
    this.#messages = new Messages(this.client, (id) => this.#directory(id));
    const directory = sessionDirectory(
      (id) => this.#directory(id),
      (id, signal) =>
        this.client.json<Session>(
          `/session/${encodeURIComponent(ids.decode(id))}`,
          { lane: "interactive", signal },
        ),
    );
    const hostedScalars = this.#usesBackgroundIndex;
    this.#transcript = new Transcript({
      retire: (id) => {
        this.#clocks.release(id);
        this.#records.release(id === undefined ? undefined : ids.decode(id));
        if (id === undefined) this.#selectionIntents.clear();
        else this.#selectionIntents.release(ids.decode(id));
        this.#releaseRevert(id);
      },
      reader: this.#messages,
      openText: (session, message, part) =>
        this.#textReports.openSource(session, message, part),
      policy: cfg.messages,
      requested: () => executor.requested(),
      prefetch: (input, signal) =>
        executor.prefetch(
          signal,
          (owned) =>
            readPrefetchedPage(
              this.#messages,
              input,
              owned,
              hostedScalars
                ? (id, turns, signal, cutoff, boundary) =>
                  this.client.readiness.run(
                    signal,
                    () =>
                      Promise.resolve(
                        this.#db.transcriptMetadata(
                          id,
                          turns,
                          cutoff,
                          boundary,
                        ),
                      ),
                    "background",
                  )
                : undefined,
            ),
        ),
      raw: (id, signal) =>
        this.client.json<Session>(
          `/session/${encodeURIComponent(ids.decode(id))}`,
          {
            lane: "interactive",
            query: { directory: this.#directory(id) },
            signal,
          },
        ),
      info: async (raw, signal) => {
        const revert = await this.#revertInfo(raw, signal);
        return {
          ...mapSession(raw),
          revert,
        };
      },
      errorState: (id) => this.#errors.snapshot(id),
      ...(hostedScalars && {
        metadata: async (id, turns, signal, cutoff, boundary) => {
          const stored = await this.client.readiness.run(
            signal,
            () =>
              Promise.resolve(
                this.#db.transcriptMetadata(id, turns, cutoff, boundary),
              ),
            "interactive",
          );
          return stored ?? await readNativeScalars(
            this.#messages,
            id,
            turns,
            signal,
            cfg.digest.batch,
            cutoff,
          );
        },
      }),
      cutoffCreated: (raw, boundary, signal) =>
        this.client.readiness.run(
          signal,
          () => Promise.resolve(this.#db.revertBoundaryCreated(raw, boundary)),
          "interactive",
        ),
      decorate: (message, raw, _directory, snapshot) => {
        if (!snapshot && this.#viewers.has(message.sessionID)) {
          this.#records.seed(raw);
        }
        return message;
      },
      retained: async (id, before, limit) =>
        (await this.#retention.readPage(id, before, limit)).map(
          recordReference,
        ),
    });
    const listSessions: SessionListReader = async (input, signal) => {
      const value = await executor.read("sessions.list", input, {
        owner: `session-list:${crypto.randomUUID()}`,
        priority: "user",
        signal,
      });
      for (const entry of value.items) {
        const current = this.#cache.row(entry.id);
        this.#sink.session(
          current
            ? {
              ...entry,
              status: current.status,
              retry: current.retry,
              attention: current.attention,
            }
            : entry,
        );
      }
      return value;
    };
    this.sessions = sessionReads(
      this.client,
      directory,
      this.#transcript,
      listSessions,
    );
    this.creation = sessionCreation(this.client);
    const launch: Launch = (...args) => this.#launch(...args);
    const nativePrompt: NativePorts["prompt"] = (() => {
      const capability = prompt(
        this.client,
        directory,
        (id) => {
          this.#abortCommands(id);
          this.#errors.cancel(id);
        },
        cfg.attachments,
        async (sessionID, messageID, origin) => {
          const pending = this.#pendingPrompts.get(sessionID) ??
            new Set<string>();
          pending.add(messageID);
          this.#pendingPrompts.set(sessionID, pending);
          this.#completionChanged(sessionID);
          await this.#retention.retainObservation(
            sessionID,
            `submission:${messageID}`,
            {
              ...(origin ? { origin } : {}),
            },
            Date.now(),
          );
        },
        this.#messages,
        async (id, messageID) =>
          !!(await this.#retention.read(id, `submission:${messageID}`)),
      );
      return {
        ...capability,
        delivery: v1PromptDelivery,
        abort: async (id, operation) => {
          const pending = [...this.#pendingPrompts.get(id) ?? []];
          await capability.abort(id, operation);
          for (const message of pending) {
            this.#consumePrompt(id, message, false);
          }
          this.#completionChanged(id);
          this.#confirmCompletion(id);
        },
        withdraw: async (id, messageID, operation) => {
          const receipt = await capability.withdraw!(
            id,
            messageID,
            operation,
          );
          if (receipt.state === "withdrawn" || receipt.state === "absent") {
            this.#consumePrompt(id, messageID, false);
            this.#confirmCompletion(id);
          }
          return receipt;
        },
        prompt: async (
          input: Parameters<typeof capability.prompt>[0],
          operation?: Parameters<typeof capability.prompt>[1],
        ) => {
          const { messageID } = input;
          this.#admitFailureTurn(input.sessionID);
          const token = this.#errors.begin(
            input.sessionID,
            undefined,
            operation?.key?.key,
          );
          try {
            const receipt = await capability.prompt(input, operation);
            // Nothing was posted: release the turn as for a refusal, but
            // record no failure; core decides what the blocker means.
            if (receipt?.state === "blocked") {
              this.#consumePrompt(input.sessionID, messageID, false);
              this.#completionChanged(input.sessionID);
              this.#confirmCompletion(input.sessionID);
            }
            return receipt;
          } catch (error) {
            if (
              error instanceof OperationFailure &&
              error.outcome === "rejected"
            ) {
              this.#consumePrompt(input.sessionID, messageID, false);
              this.#completionChanged(input.sessionID);
              this.#confirmCompletion(input.sessionID);
            }
            if (!operation?.signal.aborted) {
              await this.#requestFailure(
                input.sessionID,
                "prompt",
                error,
                undefined,
                operation?.key?.origin,
                token,
              );
            }
            throw error;
          } finally {
            this.#errors.settled(token);
          }
        },
      };
    })();
    // V1 shell tools run inside a turn, outside the native PTY registry.
    // V1 can run a shell command, but cannot advertise shell.terminate.
    const nativeShell = shell(this.client, directory, launch);
    const nativeCommands: NativePorts["commands"] = (() => {
      const capability = commands(
        this.client,
        directory,
        launch,
        this.catalogs,
        cfg.attachments,
      );
      return {
        ...capability,
        command: async (
          input: Parameters<typeof capability.command>[0],
          operation?: Parameters<typeof capability.command>[1],
        ) => {
          try {
            return await capability.command(input, operation);
          } catch (error) {
            if (!operation?.signal.aborted) {
              await this.#requestFailure(
                input.sessionID,
                "command",
                error,
                undefined,
                operation?.key?.origin,
                undefined,
                operation?.key?.key,
              );
            }
            throw error;
          }
        },
      };
    })();
    if (this.#usesBackgroundIndex) {
      const messages = this.#messages;
      const attachmentBudget = cfg.attachments.maxbytes;
      this.images = {
        list(_input, { signal }) {
          signal.throwIfAborted();
          // Only the worker can establish the gallery's contents and coverage.
          return Promise.resolve({
            items: [],
            count: 0,
            complete: false,
            unsupported: true,
          });
        },
        async attachment({ id, ref, maxBytes }, { signal }) {
          const [item] = await readV1ImageAttachment(
            messages,
            {
              sessionID: id,
              messageID: ref.message,
              partID: ref.part,
              maxBytes,
            },
            attachmentBudget,
            signal,
          );
          if (!item) return {};
          const { name, mime, dataBase64 } = item.part;
          return { attachment: { name, mime, dataBase64 } };
        },
      };
    }
    const db = this.#db, messages = this.#messages;
    this.usage = {
      async get({ id, turnID }, { signal }) {
        signal.throwIfAborted();
        ids.decode(id);
        return await readUsage(db, messages, directory, id, turnID, signal);
      },
    };
    const source = {
      getSource: async (id: string, ref: string, signal: AbortSignal) => {
        let value: ReturnType<typeof parseSourceRef>;
        try {
          value = parseSourceRef(ref);
        } catch {
          throw sourceFailure("reference");
        }
        let derived;
        if (value.origin === "record") {
          derived = (await this.#retention.read(id, value.id))?.message;
          if (!derived) throw sourceFailure("record");
        } else {
          try {
            const raw = await this.#messages.get(id, value.id, signal);
            const parts =
              raw.info.role === "assistant" && !assistantSettled(raw.info)
                ? raw.parts.map((part) => {
                  if (
                    part.type !== "text" && part.type !== "reasoning" ||
                    part.time?.end !== undefined
                  ) return part;
                  const text = this.#textReports.source(
                    id,
                    raw.info.id,
                    part.id,
                  );
                  return text === undefined ? part : { ...part, text };
                })
                : raw.parts;
            derived = deriveMessage(raw.info, parts);
          } catch (error) {
            signal?.throwIfAborted();
            throw sourceFailure(
              error instanceof NativeRequestFailure &&
                error.original instanceof HttpFailure &&
                error.original.status === 404
                ? "message"
                : error instanceof NativeRequestFailure &&
                    error.outcome === "unavailable"
                ? "unreachable"
                : "read",
            );
          }
        }
        const view = sourceAt(derived, value.path);
        if (!view) throw sourceFailure("item");
        return view;
      },
    };
    this.source = {
      read: async function readSource({ id, ref }, { signal }) {
        return { source: await source.getSource(id, ref, signal) };
      },
    };
    const nativeActions = sessionActions(
      this.client,
      directory,
      this.#db,
      this.#messages,
      async (id) =>
        (await this.client.json<Session>(
          `/session/${encodeURIComponent(ids.decode(id))}`,
          {
            lane: "interactive",
            query: { directory: await directory.resolve(id) },
          },
        )).revert?.messageID,
      launch,
    );
    const nativeSessionActions: NativePorts["sessionActions"] = {
      ...nativeActions,
      remove: async (id, operation?: NativeOperation) => {
        ids.decode(id);
        const connection = this.#connection;
        let metadata = this.#metadata(id);
        if (!metadata && this.#usesBackgroundIndex) {
          metadata = mapIndex(
            await this.client.json<Session>(
              `/session/${encodeURIComponent(ids.decode(id))}`,
              { lane: "interactive", signal: operation?.signal },
            ),
          );
          if (metadata.id !== id) {
            throw new HarnessError(
              "session",
              "Session metadata does not match the requested session.",
            );
          }
          operation?.signal.throwIfAborted();
          if (connection !== this.#connection) {
            throw new HarnessError("unavailable", "Session connection changed");
          }
          // Native action routing can reuse this read. The host only sees it
          // as routing evidence on the removal report.
          this.#cache.remember(metadata, sessionFact(metadata));
        }
        await nativeActions.remove(id, operation);
        await this.#reportNativeRemoval(id, connection, metadata);
      },
    };
    const permission = permissions(
      this.client,
      directory,
      (id) => this.#cache.row(id),
      () => this.#permissions.values(),
    );
    this.permissions = permission.contract;
    const question = questions(
      this.client,
      directory,
      (id) => this.#cache.row(id),
      this.#questions,
      (directory, signal) => this.catalogs.get(directory, "questions", signal),
    );
    this.questions = question.contract;
    const nativeRevert = revert(
      this.client,
      directory,
      this.#transcript.session.bind(this.#transcript),
      (id) => this.#observeBoundaryIdle(id),
    );
    const nativeRestore = restore(
      this.client,
      directory,
      this.#transcript.session.bind(this.#transcript),
      (id) => this.#observeBoundaryIdle(id),
    );
    this.#nativeActions = {
      prompt: nativePrompt,
      shell: nativeShell,
      commands: nativeCommands,
      sessionActions: nativeSessionActions,
      revert: nativeRevert,
      restore: nativeRestore,
    };
    const nativeProjectEdit = projectEditor(
      this.client,
      (project) => {
        this.catalogs.invalidateProject(project.id);
        const update = nativeProjectMetadata({ ...project });
        if (update) this.#sink?.projectMetadata(update, "edit");
      },
      () => this.#connection,
    );
    this.projectEditor = contractProjectEditor(nativeProjectEdit);
    this.capabilities = this.#contractCapabilities(contractReads({
      agents: agents(this.client, directory, this.catalogs),
      files: files(this.client, directory, this.catalogs),
      history: this.#history,
      models: models(this.client, directory, this.catalogs),
      resources: resources(this.client, directory, this.catalogs),
    }));
  }
  async #hydrate(
    wanted: readonly string[],
    signal: AbortSignal,
    publish = false,
    finishRow?: () => Promise<void> | undefined,
  ): Promise<void> {
    const connection = this.#connection;
    const remaining = new Set(wanted);
    const done = new Set<string>();
    const facts = hydratedFacts(this.cfg.context?.storage);
    while (remaining.size) {
      signal.throwIfAborted();
      const keys = [...remaining].filter(function unvisited(id) {
        return !done.has(id);
      });
      remaining.clear();
      if (!keys.length) break;
      const missing = keys.filter((id) =>
        !this.#hydrated.has(id) && !this.#retired.has(id)
      );
      for (
        let offset = 0;
        offset < missing.length;
        offset += this.cfg.digest.batch
      ) {
        const requested = missing.slice(offset, offset + this.cfg.digest.batch);
        const entries = await this.#readRoutingMetadata(requested, signal);
        const rows = new Map(entries.map(function indexed(row) {
          return [row.id, row] as const;
        }));
        for (const id of requested) {
          if (this.#retired.has(id)) continue;
          const row = rows.get(id);
          const current = this.#cache.row(id);
          // A status-only placeholder cannot establish a prior native identity.
          const previous = row || current?.timeCreated
            ? current
            : await facts.read(id, signal);
          signal.throwIfAborted();
          if (connection !== this.#connection) {
            throw new HarnessError("unavailable", "Session connection changed");
          }
          if (this.#retired.has(id)) continue;
          if (row) {
            const value = this.#mergeRoutingMetadata(row, current);
            if (publish) this.#sink.session(value);
            else this.#remember(value);
          } else if (previous) {
            await this.#reportNativeRemoval(id, connection, previous);
          }
          const pause = finishRow?.();
          if (pause) await pause;
        }
      }
      for (const id of keys) {
        done.add(id);
        if (this.#cache.row(id)) this.#hydrated.add(id);
        const parent = this.#cache.row(id)?.parentID;
        if (parent && !done.has(parent)) remaining.add(parent);
      }
    }
  }

  async #readRoutingMetadata(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<IndexEntry[]> {
    const connection = this.#connection;
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (connection !== this.#connection) {
        throw new HarnessError("unavailable", "Session connection changed");
      }
    };
    try {
      const sample = this.#routingSample;
      if (sample && this.#db.routingReadable) {
        const readRouting = () =>
          Promise.resolve(this.#db.routingMetadata(wanted, [sample]));
        const entries = await this.client.readiness.run(
          signal,
          readRouting,
          "background",
        );
        assertCurrent();
        if (entries) return entries;
      }
      this.#routingSample = undefined;
      // A routing acquisition proves only demanded IDs, even after restart.
      // The first positive native result authorizes later bounded file reads.
      let witness: Pick<Session, "id" | "directory"> | undefined;
      const entries: IndexEntry[] = [];
      for (const id of wanted) {
        try {
          const raw = await this.client.json<Session>(
            `/session/${encodeURIComponent(ids.decode(id))}`,
            { lane: "background", signal },
          );
          assertCurrent();
          if (ids.encode(raw.id) !== id) {
            throw new HarnessError(
              "session",
              "Native routing ID did not match the requested session",
            );
          }
          witness ??= { id: raw.id, directory: raw.directory };
          entries.push(mapIndex(raw));
        } catch (error) {
          signal.throwIfAborted();
          if (
            !(error instanceof NativeRequestFailure) ||
            !(error.original instanceof HttpFailure) ||
            error.original.status !== 404
          ) throw error;
        }
      }
      assertCurrent();
      this.#routingSample = witness;
      return entries;
    } catch (error) {
      signal.throwIfAborted();
      if (
        !(error instanceof NativeRequestFailure) ||
        error.outcome !== "unavailable"
      ) {
        throw error;
      }
      const facts = hydratedFacts(this.cfg.context?.storage);
      const rows = await Promise.all(wanted.map(function retained(id) {
        return facts.read(id, signal);
      }));
      assertCurrent();
      if (
        rows.every(function recorded(row): row is IndexEntry {
          return row !== undefined;
        })
      ) {
        return rows;
      }
      throw error;
    }
  }

  #mergeRoutingMetadata(row: IndexEntry, current?: IndexEntry): IndexEntry {
    return current
      ? {
        ...row,
        status: current.status,
        retry: current.retry,
        activity: current.activity,
        activityAuthority: current.activityAuthority,
        attention: current.attention,
      }
      : row;
  }

  #start(
    retainedSessions: readonly SessionID[] = [],
    files?: Files,
  ): Promise<void> {
    if (this.#run || this.#stopping) {
      return Promise.reject(
        new HarnessError("started", "Harness is already started"),
      );
    }
    this.#files = files;
    this.#inventoryReferences = retainedSessions.filter(ids.owns);
    this.#stream = this.#openNativeReport(true);
    const run = this.#run = {
      controller: new AbortController(),
      task: Promise.resolve(),
    };
    this.#sink = this.#publication(run.controller.signal);
    const opening = this.#retention.open();
    run.task = opening.then(async () => {
      if (!run.controller.signal.aborted) {
        this.#db.open();
        await this.#loop(run.controller.signal);
      }
    });
    this.cfg.report.status({ state: "connecting" });
    return opening;
  }
  #stop(): Promise<void> {
    if (this.#stopping) return this.#stopping;
    this.#run?.controller.abort();
    this.#controller?.abort();
    this.#stopping = this.#shutdown().finally(() => {
      this.#run = undefined;
      this.#stopping = undefined;
    });
    return this.#stopping;
  }
  #remember(entry: IndexEntry): SessionFact {
    const fact = sessionFact(entry);
    this.#cache.remember(entry, fact);
    return fact;
  }
  async #rememberHydrated(
    ids: Iterable<string>,
    signal: AbortSignal,
    finishRow: () => Promise<void> | undefined,
  ): Promise<void> {
    const facts = hydratedFacts(this.cfg.context?.storage);
    for (const id of ids) {
      const row = await facts.read(id, signal);
      signal.throwIfAborted();
      if (!row || this.#retired.has(id)) continue;
      this.#remember(this.#mergeRoutingMetadata(row, this.#cache.row(id)));
      const pause = finishRow();
      if (pause) await pause;
    }
  }
  #reportSessions(entries: IndexEntry[], complete = false): void {
    const stream = this.#stream;
    if (stream) {
      const upsert = entries.filter((entry) => !this.#retired.has(entry.id))
        .map(this.#remember.bind(this));
      this.cfg.report.sessions({
        stream,
        upsert,
        ...(complete
          ? {
            complete: {
              authority: "current",
              scope: {},
              ids: upsert.map(function id(fact) {
                return fact.id;
              }),
            },
          }
          : {}),
      });
    }
  }
  #closeReport(): void {
    const stream = this.#stream;
    this.#stream = undefined;
    if (stream) this.cfg.report.close({ stream });
  }
  async readReportedMessage(
    session: SessionID,
    messageID: string,
    signal: AbortSignal,
  ): Promise<MessageFact | undefined> {
    const raw = await this.#messages.get(session, messageID, signal);
    signal.throwIfAborted();
    const cutoff = this.#reverts.get(session);
    if (
      ids.encode(raw.info.sessionID) !== session || raw.info.id !== messageID ||
      cutoff && raw.info.id >= cutoff
    ) return;
    const parts = raw.info.role === "assistant" && !assistantSettled(raw.info)
      ? raw.parts.map((part) =>
        (part.type === "text" || part.type === "reasoning") &&
          part.time?.start !== undefined && part.time.end === undefined
          ? {
            ...part,
            text: this.#textReports.checkpoint(
              session,
              messageID,
              part.id,
              part.text ?? "",
            ),
          }
          : part
      )
      : raw.parts;
    if (this.#viewers.has(session)) this.#records.seed(raw);
    const message = mapMessage(raw.info, parts);
    return transcriptMessageFact(
      message,
      parts,
      raw.info.role === "assistant" && !raw.info.summary
        ? questionStep(raw.info, partClocks(raw.parts))
        : undefined,
    );
  }
  async readProjects(signal: AbortSignal): Promise<NativeProjectListResult> {
    const result = await this.#readProjectScope(signal);
    if (!result) {
      if (this.#usesBackgroundIndex) return projectFacts([]);
      throw new HarnessError("unavailable", "Native projects unavailable");
    }
    return projectFacts(result.projects);
  }

  async #readProjectScope(
    signal: AbortSignal,
    directory?: string,
    publish?: Parameters<typeof readLocalProjects>[3]["publish"],
  ): ReturnType<typeof readLocalProjects> {
    const connection = this.#connection;
    const assertCurrent = () => {
      signal.throwIfAborted();
      if (connection !== this.#connection) {
        throw new Error("Native project connection was replaced");
      }
    };
    const inventory = await readLocalProjects(
      this.client,
      harnessDb(this.cfg),
      signal,
      {
        directory,
        batch: this.cfg.digest.batch,
        assertCurrent,
        publish,
        yieldTurn: () => new Promise((resolve) => setTimeout(resolve, 0)),
      },
      (error) => this.diagnostic("warn", "native projects unavailable", error),
      this.cfg.context?.admission,
    );
    assertCurrent();
    return inventory;
  }

  get #usesBackgroundIndex(): boolean {
    return this.cfg.context?.admission !== undefined;
  }

  async #refreshProjectScope(
    controller: AbortController,
    directory?: string,
  ): Promise<void> {
    const inventory = await this.#readProjectScope(
      controller.signal,
      directory,
    );
    if (inventory && this.#current(controller)) {
      this.#sink.projectSeeds(inventory.projects);
    }
  }
  liveOutcomes(
    input: SessionsLiveInput,
    call: Call,
  ): Promise<SessionsLiveOutcomesResult> {
    call.signal.throwIfAborted();
    const items: SessionsLiveOutcomesResult["items"][number][] = [];
    const parents = new Set<SessionID>();
    for (const id of new Set(input.ids)) {
      const fact = this.#cache.fact(id);
      if (!fact || this.#retired.has(id)) continue;
      if (fact.parentID) parents.add(fact.parentID);
      items.push({
        id,
        parentID: fact.parentID,
        terminal: fact.activity?.terminal,
      });
    }
    for (const parentID of parents) this.#observeDelivery({ parentID });
    return Promise.resolve({ items });
  }
  #publication(signal: AbortSignal): Publication {
    const evidence = (entry: IndexEntry): IndexEntry => {
      if (this.#idle.get(entry.id) === this.#connection && !signal.aborted) {
        this.#terminals.set(
          entry.id,
          latestTerminal(
            this.#terminals.get(entry.id),
            this.#terminalCandidates.get(entry.id),
          ),
        );
      }
      const connected = !signal.aborted && !!this.#controller &&
        !this.#controller.signal.aborted;
      const terminal = this.#terminals.get(entry.id);
      const execution = this.#liveWork.get(entry.id);
      return ({
        ...entry,
        activity: {
          ...terminal,
          completion: connected
            ? this.#completionEvidence(entry.id)
            : undefined,
          ...(terminal?.terminal !== undefined &&
              entry.activity?.terminal === terminal.terminal &&
              entry.activity.terminalOrigin === "historical"
            ? { terminalOrigin: "historical" as const }
            : {}),
          work: {
            keys: execution ? [execution.key] : [],
            fresh: connected &&
              (execution
                ? execution.generation === this.#connection
                : entry.status === "idle" &&
                  entry.activityAuthority === "current"),
            items: execution
              ? [{
                id: execution.key,
                kind: "execution",
                label: "Execution",
                title: entry.title,
                startedAt: execution.startedAt,
              }]
              : [],
          },
        },
      });
    };
    return connectionPublication(
      {
        session: (entry) => this.#reportSessions([evidence(entry)]),
        packet: (entries) =>
          this.#reportSessions(
            entries.map(evidence),
            !this.#usesBackgroundIndex,
          ),
      },
      this.cfg.report,
      () => this.#stream,
      signal,
    );
  }
  #liveWork = new Map<string, ObservedExecution>();
  /** V1 has no busy timestamp. Keep the first positive observation until idle. */
  #observeExecution(id: string): void {
    if (this.#liveWork.get(id)?.generation === this.#connection) return;
    this.#liveWork.set(id, {
      key: `execution:${this.#connection}:${id}`,
      generation: this.#connection,
      startedAt: Date.now(),
    });
  }
  async #reviewActivity(controller: AbortController): Promise<void> {
    const connection = this.#connection;
    const byDirectory = new Map<string, Map<string, ObservedExecution>>();
    for (const [id, work] of this.#liveWork) {
      const directory = this.#cache.row(id)?.directory;
      if (!directory || work.generation !== connection) continue;
      const group = byDirectory.get(directory) ?? new Map();
      group.set(id, work);
      byDirectory.set(directory, group);
    }
    for (const [directory, owners] of byDirectory) {
      if (!this.#current(controller) || connection !== this.#connection) return;
      try {
        const rows = await this.#catalogExecutor.read("activity.status", {
          directory,
        }, {
          owner: JSON.stringify(["activity", directory, connection]),
          priority: "attention",
          signal: controller.signal,
        });
        if (!this.#current(controller) || connection !== this.#connection) {
          return;
        }
        const running = new Set<string>(
          rows.filter((row) => row.status !== "idle").map((row) => row.id),
        );
        for (const [id, owner] of owners) {
          const entry = this.#cache.row(id);
          if (
            running.has(id) || this.#liveWork.get(id) !== owner ||
            entry?.directory !== directory
          ) continue;
          this.#liveWork.delete(id);
          this.#idle.set(id, connection);
          this.#pendingPrompts.delete(id);
          this.#sink.activity(id, { state: "idle" });
          this.#sink.session({
            ...entry,
            status: "idle",
            retry: undefined,
          });
          this.#confirmCompletion(id);
        }
      } catch (error) {
        if (this.#current(controller)) {
          this.diagnostic("warn", "native activity review", error);
        }
      }
    }
  }
  #pendingPrompts = new Map<string, Set<string>>();
  #completionReads = new Map<string, object>();
  #confirmedIdle = new Map<string, number>();
  #completionEvidence(
    id: string,
  ): NonNullable<IndexEntry["activity"]>["completion"] {
    const continuation = [...this.#pendingPrompts.get(id) ?? []];
    const pending = [...continuation];
    if (this.#completionReads.has(id)) pending.push("native-confirmation");
    const confirmed = this.#confirmedIdle.get(id);
    return pending.length || confirmed !== undefined
      ? { pending, continuation, confirmed }
      : undefined;
  }
  #completionChanged(id: string): void {
    this.#completionReads.delete(id);
    this.#confirmedIdle.delete(id);
    const entry = this.#cache.row(id);
    if (entry) this.#sink.session(entry);
  }
  #consumePrompt(id: string, message: string, causal: boolean): void {
    const pending = this.#pendingPrompts.get(id);
    if (!pending) return;
    // V1's native message identities are ascending. The assistant's parent
    // is the last user message in that pass, including earlier queued input.
    for (const key of pending) {
      if (key === message || causal && key < message) pending.delete(key);
    }
    if (!pending.size) this.#pendingPrompts.delete(id);
  }
  #confirmCompletion(id: string): void {
    const controller = this.#controller, generation = this.#connection;
    const entry = this.#cache.row(id);
    const terminal = entry?.activity?.terminal;
    if (
      !controller || !this.#current(controller) ||
      this.#idle.get(id) !== generation ||
      !terminal || entry?.activity?.outcome !== "succeeded" ||
      this.#terminalCandidates.get(id)?.terminal !== terminal ||
      this.#pendingPrompts.get(id)?.size ||
      this.#confirmedIdle.get(id) === terminal || this.#completionReads.has(id)
    ) return;
    const read = {};
    this.#completionReads.set(id, read);
    this.#sink.session(entry);
    const current = () =>
      this.#current(controller) && this.#connection === generation &&
      this.#completionReads.get(id) === read;
    // V1 tasks and model shell results join the native prompt loop. Its idle
    // inventory plus the delivered input identities above form the barrier.
    void this.client.json<Record<string, { type: string }>>("/session/status", {
      lane: "background",
      query: { directory: entry.directory },
      signal: controller.signal,
    }).then((rows) => {
      if (!current()) return;
      const status = rows[ids.decode(id)];
      if (
        (!status || status.type === "idle") &&
        this.#terminals.get(id)?.terminal === terminal
      ) {
        this.#confirmedIdle.set(id, terminal);
      }
    }).catch((error) => {
      if (current()) {
        this.diagnostic("warn", "native completion confirmation", error);
      }
    }).finally(() => {
      if (!current()) return;
      this.#completionReads.delete(id);
      const entry = this.#cache.row(id);
      if (entry) this.#sink.session(entry);
    });
  }
  #terminals = new Map<string, TerminalEvidence>();
  async #resumeRetry(sessionID: string): Promise<void> {
    const turn = this.#failureTurns.get(sessionID);
    if (!turn?.retryRecord) return;
    const record = await this.#retention.read(sessionID, turn.retryRecord);
    turn.retryRecord = undefined;
    const retry = record?.message?.runStatus;
    if (!record?.message || retry?.state !== "retrying") return;
    const resumed = {
      ...record.message,
      runStatus: {
        state: "running" as const,
        turnID: retry.turnID,
        at: Math.max(Date.now(), retry.at + 1),
      },
    };
    await this.#retention.retain({ ...record, message: resumed });
    if (this.#viewers.has(sessionID)) {
      this.#sink?.transcript(
        sessionID,
        messageChange(recordReference(resumed)),
      );
    }
  }
  readonly #deliveryObservations = new DeliveryObservations(
    () => this.cfg.context?.storage,
  );
  readonly #deliveryWrites = new Set<Promise<void>>();
  #observeDelivery(observation: DeliveryObservation): void {
    const signal = this.#controller?.signal;
    if (!signal || signal.aborted) return;
    const write = this.#deliveryObservations.remember(observation, signal)
      .catch((error) => {
        if (!signal.aborted) {
          this.diagnostic("warn", "delivery evidence unavailable", error);
        }
      })
      .finally(() => this.#deliveryWrites.delete(write));
    this.#deliveryWrites.add(write);
  }
  #terminalCandidates = new Map<string, TerminalEvidence>();
  #idle = new Map<string, number>();
  #permissionInventories = new Map<string, number>();
  #permissionCaptures = new Set<{
    directory: string;
    connection: number;
    changes: Map<string, PendingPermission | undefined>;
  }>();
  #pendingCoverageReads = new Map<string, { sessions: Set<string> }>();
  #coverageReads = new Set<Promise<void>>();
  #markPermissionsUncertain(): void {
    for (const [id, value] of this.#permissions) {
      if (value.fresh) this.#permissions.set(id, { ...value, fresh: false });
    }
  }
  #recordPermissionChange(
    directory: string | undefined,
    id: string,
    value: PendingPermission | undefined,
  ): void {
    for (const capture of this.#permissionCaptures) {
      if (
        capture.connection === this.#connection &&
        (value === undefined
          ? directory === undefined || capture.directory === directory
          : capture.directory === directory)
      ) {
        capture.changes.set(id, value);
      }
    }
  }
  #retainPermission(request: PermissionRequest): void {
    void this.#errors.retainHistory(
      request.sessionID,
      `permission.observe:${request.id}`,
      () =>
        this.#retention.retainObservation(
          request.sessionID,
          `permission:${request.id}`,
          { ...request },
          request.time,
        ),
    ).catch((error) =>
      this.diagnostic("warn", "pending permission history", error)
    );
  }
  /** A session deleted during an inventory read keeps its requests retired. */
  #liveOwnerRows<T extends { sessionID: string }>(rows: readonly T[]): T[] {
    return rows.filter(({ sessionID }) => !this.#retired.has(sessionID));
  }
  #emitSessionRequestCoverage(
    sessionID: string,
    directory: string,
    connection: number,
    kinds: readonly ("permission" | "question")[] = ["permission", "question"],
  ): void {
    const stream = this.#stream;
    if (
      !stream || this.#connection !== connection || this.#retired.has(sessionID)
    ) return;
    for (const kind of kinds) {
      const known = kind === "permission"
        ? this.#permissionInventories.get(directory) === connection
        : this.#questions.known(directory);
      if (!known) continue;
      const ids = kind === "permission"
        ? [...this.#permissions.values()]
          .filter((p) => p.request.sessionID === sessionID)
          .map((p) => p.request.id)
        : [...this.#questions.values()]
          .filter((q) => q.request.sessionID === sessionID)
          .map((q) => q.request.id);
      this.cfg.report.requests({
        stream,
        session: sessionID as SessionID,
        complete: {
          kind,
          ids,
          authority: "current",
        },
      });
    }
  }
  #ensureSessionRequestCoverage(
    sessionID: string,
    directory: string,
    controller: AbortController,
  ): void {
    if (!this.#current(controller)) return;
    const connection = this.#connection;
    this.#emitSessionRequestCoverage(sessionID, directory, connection);
    const needPermissions =
      this.#permissionInventories.get(directory) !== connection;
    const needQuestions = !this.#questions.known(directory);
    if (!needPermissions && !needQuestions) return;
    const key = `${connection}\0${directory}`;
    const existing = this.#pendingCoverageReads.get(key);
    if (existing) {
      existing.sessions.add(sessionID);
      return;
    }
    const entry = { sessions: new Set([sessionID]) };
    this.#pendingCoverageReads.set(key, entry);
    const task = this.#readDirectoryPending(
      directory,
      entry.sessions,
      controller,
      connection,
    ).finally(() => {
      if (this.#pendingCoverageReads.get(key) === entry) {
        this.#pendingCoverageReads.delete(key);
      }
      this.#coverageReads.delete(task);
    });
    this.#coverageReads.add(task);
  }
  async #readDirectoryPending(
    directory: string,
    sessions: ReadonlySet<string>,
    controller: AbortController,
    connection: number,
  ): Promise<void> {
    const deadline = new AbortController();
    const budget = this.cfg.harness.requestms > 0
      ? this.cfg.harness.requestms
      : 60_000;
    const timer = setTimeout(() => deadline.abort(), budget);
    const signal = AbortSignal.any([controller.signal, deadline.signal]);
    const options = {
      owner: JSON.stringify(["activity", directory, connection]),
      priority: "attention" as const,
      signal,
    };
    const emit = (kind: "permission" | "question") => {
      if (!this.#current(controller) || this.#connection !== connection) return;
      for (const sessionID of sessions) {
        this.#emitSessionRequestCoverage(sessionID, directory, connection, [
          kind,
        ]);
      }
    };
    try {
      if (this.#permissionInventories.get(directory) !== connection) {
        const capture = {
          directory,
          connection,
          changes: new Map<string, PendingPermission | undefined>(),
        };
        this.#permissionCaptures.add(capture);
        try {
          const rows = this.#liveOwnerRows(
            await this.#catalogExecutor.read(
              "activity.permissions",
              { directory },
              options,
            ),
          );
          if (
            !this.#current(controller) || this.#connection !== connection
          ) return;
          signal.throwIfAborted();
          const next = new Map<string, PendingPermission>(
            rows.map((request) => {
              this.#retainPermission(request);
              const previous = this.#permissions.get(request.id);
              return [
                request.id,
                {
                  directory,
                  generation: connection,
                  fresh: true,
                  tool: previous?.tool,
                  request: {
                    ...request,
                    time: previous?.request.time ?? request.time,
                  },
                },
              ];
            }),
          );
          for (const [id, value] of capture.changes) {
            if (value) next.set(id, value);
            else next.delete(id);
          }
          for (const [id, value] of this.#permissions) {
            if (value.directory === directory && !next.has(id)) {
              this.#permissions.delete(id);
              this.#sink.requests(value.request.sessionID, { remove: [id] });
            }
          }
          for (const [id, value] of next) {
            const previous = this.#permissions.get(id);
            if (
              previous && previous.request.sessionID !== value.request.sessionID
            ) {
              this.#sink.requests(previous.request.sessionID, { remove: [id] });
            }
            this.#permissions.set(id, value);
            this.#sink.requests(value.request.sessionID, {
              upsert: [permissionFact(value.request, value.fresh)],
            });
          }
          this.#permissionInventories.set(directory, connection);
          emit("permission");
        } catch (error) {
          if (this.#current(controller) && this.#connection === connection) {
            this.diagnostic(
              "warn",
              `session.created directory ${
                JSON.stringify(directory)
              } activity.permissions`,
              error,
            );
          }
        } finally {
          this.#permissionCaptures.delete(capture);
        }
      }
      if (
        this.#current(controller) && this.#connection === connection &&
        !this.#questions.known(directory)
      ) {
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const capture = this.#questions.capture(directory);
            try {
              const rows = this.#liveOwnerRows(
                await this.#catalogExecutor.read(
                  "catalog.questions",
                  { directory },
                  options,
                ),
              );
              if (
                !this.#current(controller) || this.#connection !== connection
              ) return;
              signal.throwIfAborted();
              if (capture.commit(rows)) {
                this.catalogs.update(
                  directory,
                  "questions",
                  this.#questions.directory(directory),
                );
                emit("question");
                break;
              }
            } finally {
              capture.release();
            }
          }
        } catch (error) {
          if (this.#current(controller) && this.#connection === connection) {
            this.diagnostic(
              "warn",
              `session.created directory ${
                JSON.stringify(directory)
              } catalog.questions`,
              error,
            );
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  async #shutdown(): Promise<void> {
    this.#textReports.release();
    for (const release of this.#modelLeases.values()) release();
    this.#modelLeases.clear();
    this.#unknownAppendBase.clear();
    this.#replyOutput.release();
    this.#held.clear();
    this.#cutLive = undefined;
    this.#viewers.clear();
    this.#failureTurns.clear();
    this.#failureAttempts.clear();
    this.#abortCommands();
    this.#errors.reset();
    this.#transcript.release();
    await this.catalogs.stop();
    await this.#catalogExecutor.stop();
    await Promise.allSettled(this.#coverageReads);
    this.#coverageReads.clear();
    this.#pendingCoverageReads.clear();
    this.#permissionCaptures.clear();
    this.#files = undefined;
    this.#permissions.clear();
    this.#questions.clear();
    this.#permissionInventories.clear();
    this.#liveWork.clear();
    this.#pendingPrompts.clear();
    this.#completionReads.clear();
    this.#confirmedIdle.clear();
    this.#terminals.clear();
    this.#terminalCandidates.clear();
    this.#idle.clear();
    this.#boundaryIdle.clear();
    this.#selectionIntents.clear();
    this.#reverts.clear();
    this.#revertRecords.clear();
    this.#retired.clear();
    this.#closeReport();
    this.#cache.clear();
    const completed = await Promise.allSettled([
      this.#run?.task,
      ...[...this.#commands.values()].map((request) => request.task),
    ]);
    await Promise.all(this.#deliveryWrites);
    await this.#retention.drain();
    this.#db.close();
    this.#history.close();
    const failed = completed.filter(
      function failed(result): result is PromiseRejectedResult {
        return result.status === "rejected" &&
          !(result.reason instanceof DOMException &&
            result.reason.name === "AbortError");
      },
    );
    if (failed.length) {
      throw new AggregateError(
        failed.map((result) => result.reason),
        "Harness lifetime failed",
      );
    }
  }
  #releaseView(id: string): void {
    this.#viewers.delete(id);
    this.#unknownAppendBase.delete(id);
    this.#errors.release(id);
    this.#reverts.delete(id);
    this.#clocks.release(id);
    this.#records.release(ids.decode(id));
    this.#selectionIntents.release(ids.decode(id));
    this.#releaseRevert(id);
    this.#transcript.release(id);
  }
  #directory(id: string): string | undefined {
    return this.#cache.row(id)?.directory;
  }
  #releaseRevert(id?: string): void {
    for (const [key, controller] of this.#revertReads) {
      if (id !== undefined && key !== id) continue;
      this.#revertReads.delete(key);
      controller.abort();
    }
  }
  async #revertInfo(
    session: Session,
    signal = this.#controller?.signal,
    priority: NativeReadPriority = "user",
  ): Promise<NativeRevertInfo | undefined> {
    const id = ids.encode(session.id);
    if (!session.revert) {
      this.#reverts.delete(id);
      this.#revertRecords.delete(id);
      return;
    }
    if (this.#viewers.has(id)) {
      this.#reverts.set(id, session.revert.messageID);
    }
    const previous = this.#revertRecords.get(id);
    if (previous?.boundaryID === session.revert.messageID) {
      const files = session.revert.diff
        ? nativeDiff(session.revert.diff)
        : mapDiffs(session.summary?.diffs || []);
      return {
        ...await previous.record,
        files: files.map(({ path, additions, deletions }) => ({
          path,
          additions,
          deletions,
        })),
      };
    }
    const record = this.#resolveRevert(session, signal, priority);
    this.#revertRecords.set(id, {
      boundaryID: session.revert.messageID,
      record,
    });
    try {
      return await record;
    } catch (error) {
      if (this.#revertRecords.get(id)?.record === record) {
        this.#revertRecords.delete(id);
      }
      throw error;
    }
  }
  async #resolveRevert(
    session: Session,
    signal: AbortSignal | undefined,
    priority: NativeReadPriority,
  ): Promise<NativeRevertInfo> {
    const id = ids.encode(session.id), boundaryID = session.revert!.messageID;
    const connection = this.#connection;
    const owned = signal ?? new AbortController().signal;
    const readNativeRevert = () => {
      if (connection !== this.#connection) {
        throw new HarnessError("unavailable", "Session connection changed");
      }
      return Promise.resolve(
        this.#db.revertEvidence(
          session,
          boundaryID,
          this.cfg.attachments,
          owned,
        ),
      );
    };
    const evidence = await this.client.readiness.run(
      owned,
      readNativeRevert,
      priority === "background" ? "background" : "interactive",
    );
    let messageIDs = evidence?.messageIDs;
    let prompt = evidence?.prompt;
    if (messageIDs === undefined) {
      messageIDs = [];
      let boundary: import("./messages.ts").NativeMessage | undefined;
      let command: string | undefined;
      for await (
        const message of this.#messages.scan(id, session.directory, signal)
      ) {
        if (
          message.info.role === "assistant" &&
          message.info.parentID === boundaryID
        ) {
          const input = message.parts.find((p) =>
            p.type === "tool" && p.tool === "bash"
          )?.state?.input.command;
          if (typeof input === "string") command = input;
        }
        if (
          message.info.id >= boundaryID
        ) {
          messageIDs.push(message.info.id);
          if (message.info.id === boundaryID) boundary = message;
        }
      }
      messageIDs.sort();
      if (boundary) {
        const shell = boundary.parts.some((p) =>
          p.type === "text" && p.synthetic &&
          p.text === "The following tool was executed by the user"
        );
        prompt = historyEntry(
          boundary.info.id,
          boundary.info.time.created,
          boundary.parts,
          shell ? command : undefined,
        );
      }
    }
    const files = session.revert!.diff
      ? nativeDiff(session.revert!.diff)
      : mapDiffs(session.summary?.diffs || []);
    return {
      boundaryID,
      messageIDs,
      prompt,
      files: files.map(({ path, additions, deletions }) => ({
        path,
        additions,
        deletions,
      })),
    };
  }
  async #failureCreated(sessionID: string, recordID?: string): Promise<number> {
    const previous = recordID &&
      await this.#retention.read(sessionID, recordID);
    if (previous) return previous.created;
    // Retained timestamps are the transcript's ordering keys. Allocate once at
    // receipt, including equal/backward clocks; updates keep their original key.
    const latest = (await this.#retention.readPage(sessionID, undefined, 1))[0];
    return Math.max(
      Date.now(),
      this.#failureTurns.get(sessionID)?.created ?? 0,
      latest ? latest.time.created + 1 : 0,
    );
  }
  async #requestFailure(
    sessionID: string,
    action: string,
    error: unknown,
    recordID?: string,
    origin?: Operation["origin"],
    request?: ErrorRequest,
    requestID?: string,
  ): Promise<void> {
    if (!this.#errors.accepts(sessionID)) return;
    if (
      !(error instanceof OperationFailure) ||
      !(error.outcome === "rejected" ||
        error.outcome === "unknown" && error.facts?.status !== undefined)
    ) {
      return;
    }
    // Launch failures may already have been retained before the capability's
    // admission promise rejects; preparation failures reach this owner here.
    if (error.facts?.record) return;
    const failure = {
      code: error.code,
      retry: error.outcome === "rejected"
        ? "new-intent" as const
        : "none" as const,
      diagnosticID: error.diagnosticID,
      facts: {
        ...error.facts,
        action: `session.${action}`,
        origin,
        target: { sessionID, label: this.#cache.row(sessionID)?.title },
        outcome: error.outcome,
      },
    };
    const message = requestFailureRecord(
      sessionID,
      failure,
      await this.#failureCreated(sessionID, recordID),
      undefined,
      recordID,
    );
    // Keep the original native failure class/certainty and diagnostic identity;
    // annotate its producer-selected facts only after the retained record exists.
    const record = message.parts[0].publicFailure?.facts?.record;
    await this.#retention.retain({
      id: message.id,
      sessionID,
      created: message.time.created,
      message,
    });
    if (error.facts && record) {
      error.facts.record = record;
      error.facts.origin = failure.facts.origin;
    }
    if (this.#viewers.has(sessionID)) {
      this.#sink.transcript(sessionID, messageChange(message));
    }
    // Retained failure and inline observation borrow one diagnostic. Launch
    // failures consume their existing token; preparation failures have no launch.
    const token = request ?? this.#errors.begin(
      sessionID,
      action === "shell" || action === "command" || action === "compact"
        ? action
        : undefined,
      requestID,
    );
    const cause = error instanceof NativeRequestFailure
      ? error.original
      : error;
    this.#errors.http(token, {
      ...(cause instanceof HttpFailure
        ? { ...cause.detail, status: cause.status }
        : {
          message: errorMessage(error),
          kind: error instanceof Error ? error.name : "Error",
        }),
      ...(message.parts[0].kind === "external"
        ? { failure: message.parts[0].publicFailure }
        : {}),
    });
  }
  /** An admitted operation cannot borrow a previous prompt's causal anchor. */
  #admitFailureTurn(sessionID: string): void {
    this.#failureAttempts.retire(sessionID);
    const turn = this.#failureTurns.get(sessionID);
    this.#failureTurns.set(sessionID, { created: turn?.created });
  }
  #launch(
    sessionID: string,
    operation: Parameters<Launch>[1],
    path: string,
    options: Parameters<Launch>[3],
  ): ReturnType<Launch> {
    if (this.#stopped) throw new HarnessError("stopped", "Harness is stopped");
    this.#admitFailureTurn(sessionID);
    const controller = new AbortController();
    const token = this.#errors.begin(
      sessionID,
      operation,
      options?.operation?.key?.key,
    );
    // V1 session.error has no request key. Only this HTTP continuation owns
    // the launch record; the event path can only borrow observed prompt facts.
    const recordID = `request:failure:launch:${token.id}`;
    const native = this.client.json<void>(path, {
      ...options,
      signal: controller.signal,
      classification: "effect",
    });
    // The effect owner settles its diagnostic before the caller can handle
    // the same rejection as a preparation failure.
    const settled = native.catch(
      async (error: unknown) => {
        if (!this.#stopped && !controller.signal.aborted) {
          await this.#requestFailure(
            sessionID,
            operation,
            error,
            recordID,
            options?.operation?.key?.origin,
            token,
          );
          const cause = error instanceof NativeRequestFailure
            ? error.original
            : error;
          this.#errors.http(
            token,
            cause instanceof HttpFailure
              ? {
                ...cause.detail,
                status: cause.status,
                ...(error instanceof NativeRequestFailure
                  ? { failure: error.failure }
                  : {}),
              }
              : {
                message: errorMessage(error),
                kind: error instanceof Error ? error.name : "Error",
              },
          );
        }
        throw error;
      },
    ).finally(() => {
      this.#errors.settled(token);
      this.#commands.delete(controller);
    });
    const request = settled.then(function succeeded() {}, function failed() {});
    this.#commands.set(controller, { sessionID, task: request });
    return { admitted: settled, settled };
  }
  #abortCommands(sessionID?: string): void {
    if (sessionID) this.#failureAttempts.retire(sessionID);
    else this.#failureAttempts.clear();
    for (const [controller, request] of this.#commands) {
      if (sessionID === undefined || request.sessionID === sessionID) {
        controller.abort();
      }
    }
  }
  #publishErrors(sessionID: string, errorState: SessionFailureFact): void {
    if (this.#stopped) return;
    const entry = this.#cache.row(sessionID);
    if (entry) {
      this.#errorEntry(entry, errorState);
      this.#sink.session(entry);
    }
    this.#sink.transcript(sessionID, { state: { failure: errorState } });
  }
  #errorEntry(
    entry: IndexEntry,
    errorState = this.#errors.snapshot(entry.id),
  ): void {
    entry.attention.errorState = errorState;
    const error = sessionErrorMessage(errorState);
    if (error) entry.attention.error = error;
    else delete entry.attention.error;
  }
  #current(controller: AbortController): boolean {
    return !this.#stopped && this.#controller === controller &&
      !controller.signal.aborted;
  }
  #disconnect(controller: AbortController): void {
    if (this.#controller === controller && !controller.signal.aborted) {
      this.#textReports.disconnect();
    }
    controller.abort();
  }
  #boundaryIdle = new Map<string, Set<BoundaryIdle>>();
  #observeBoundaryIdle(id: string) {
    const signal = this.#controller?.signal;
    if (!signal) return undefined;
    signal.throwIfAborted();
    const idle = new BoundaryIdle(signal);
    const observations = this.#boundaryIdle.get(id) ?? new Set<BoundaryIdle>();
    observations.add(idle);
    this.#boundaryIdle.set(id, observations);
    return {
      idle,
      close: () => {
        observations.delete(idle);
        if (!observations.size) this.#boundaryIdle.delete(id);
      },
    };
  }
  #openNativeReport(_restarted: boolean): StreamID {
    return this.cfg.report.open({
      label: "opencode-v1",
      instanceRestarted: true,
    }).stream;
  }
  #readyReader(controller: AbortController): void {
    if (
      !this.#current(controller) || this.#readerConnection === this.#connection
    ) return;
    const replaced = this.#readerConnection > 0;
    this.#readerConnection = this.#connection;
    if (replaced) this.cfg.report.status({ readerSetupChanged: true });
  }
  async #loop(signal: AbortSignal): Promise<void> {
    const backoff = new Backoff(this.cfg.harness.reconnectmax);
    let first = true;
    while (!signal.aborted) {
      const controller = this.#controller = new AbortController();
      this.#stream ??= this.#openNativeReport(!first);
      first = false;
      const sink = this.#sink = this.#publication(controller.signal);
      this.#transcript.invalidate();
      controller.signal.addEventListener("abort", () => {
        this.#clocks.release();
        this.#selectionIntents.clear();
        this.#releaseRevert();
      }, { once: true });
      const watchdog = new Watchdog(
        this.cfg.harness.heartbeattimeout * 1000,
        () => this.#disconnect(controller),
        this.#watchdogTimers,
      );
      let chain = Promise.resolve(), bootstrapping = false, ready = false;
      this.#cutLive = (id, owner) => {
        // Before readiness the bootstrap cut owns all demands. Once ready,
        // serialize a new hold with the same queue that owns native events.
        if (!ready || !this.#current(controller)) return Promise.resolve();
        const held = () => this.#held.get(id) === owner;
        return chain = chain.then(() =>
          this.#snapshotHeldTranscript(id, held, controller)
        );
      };
      let review: Promise<void> | undefined;
      const buffered: Envelope[] = [];
      let bufferedBytes = 0;
      try {
        const health = await this.client.json<{ version: string }>(
          "/global/health",
          { lane: "interactive", signal: controller.signal },
        );
        controller.signal.throwIfAborted();
        this.cfg.report.status({ runtimeVersion: health.version });
        watchdog.touch();
        const response = await this.client.request("/global/event", {
          lane: "interactive",
          signal: controller.signal,
          classification: "stream",
        });
        if (!this.#current(controller)) {
          await response.body?.cancel();
          controller.signal.throwIfAborted();
        }
        await consumeEvents(
          response,
          () => watchdog.touch(),
          (event, textLength) => {
            if (!this.#current(controller)) return;
            if (event.payload.type === "server.connected") {
              if (bootstrapping) return;
              bootstrapping = true;
              this.#markPermissionsUncertain();
              this.#questions.uncertain();
              this.catalogs.reset();
              backoff.connected();
              chain = this.#bootstrap(controller).then(async () => {
                if (!this.#current(controller)) return;
                await this.#snapshotHeldTranscripts(controller);
                if (!this.#current(controller)) return;
                ready = true;
                sink.connection("connected");
                if (!this.#current(controller)) return;
                sink.bootstrapComplete();
                bufferedBytes = 0;
                for (const pending of buffered.splice(0)) {
                  if (!this.#current(controller)) break;
                  await this.#handle(pending, controller);
                }
                this.#readyReader(controller);
                review = reviewActivity(
                  controller.signal,
                  () => this.#reviewActivity(controller),
                );
              }).catch((error) => {
                if (this.#current(controller)) {
                  this.diagnostic("warn", "bootstrap", error);
                }
                this.#disconnect(controller);
              });
            } else if (event.payload.type !== "server.heartbeat") {
              if (!ready) {
                // Bound both object count and retained serialized UTF-16 text.
                // One overflowing frame remains owned by the paused parser.
                const bytes = textLength * 2;
                if (
                  buffered.length < BOOTSTRAP_EVENT_LIMIT &&
                  bufferedBytes + bytes <= BOOTSTRAP_TEXT_BUDGET
                ) {
                  buffered.push(event);
                  bufferedBytes += bytes;
                  return;
                }
                // Our own backpressure makes transport heartbeats unobservable;
                // finite bootstrap requests still own their cancellation/deadline.
                watchdog.stop();
                chain = chain.then(() => this.#handle(event, controller))
                  .finally(() => {
                    if (this.#current(controller)) watchdog.touch();
                  });
                return chain;
              }
              chain = chain.then(() => this.#handle(event, controller));
              // Once bootstrap is ready, the parser owns at most the event being
              // forwarded, rather than accumulating content in a promise queue.
              return chain;
            }
          },
          (type) => {
            if (
              contentEvents.has(type) || type === "server.connected" ||
              type === "server.heartbeat"
            ) return true;
            this.#ignored(type);
            return false;
          },
          (error) => this.diagnostic("warn", "harness event", error),
          () => {
            if (bootstrapping && !ready) this.#disconnect(controller);
          },
        );
      } catch (error) {
        if (this.#current(controller)) {
          this.diagnostic("warn", "harness stream", error);
        }
      } finally {
        watchdog.stop();
        this.#disconnect(controller);
        await chain;
        await review;
        buffered.length = 0;
        this.#controller = undefined;
        this.#cutLive = undefined;
      }
      if (signal.aborted) break;
      for (const entry of this.#cache.entries()) {
        this.#remember({
          ...entry,
          activity: {
            ...entry.activity,
            work: { keys: entry.activity?.work?.keys ?? [], fresh: false },
          },
          activityAuthority: "stale",
        });
      }
      this.#closeReport();
      this.cfg.report.status({ state: "reconnecting" });
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, backoff.next());
        signal.addEventListener("abort", wake, { once: true });
        if (signal.aborted) wake();
      });
    }
  }
  async #snapshotHeldTranscripts(controller: AbortController): Promise<void> {
    // Iterate the live map: holds registered during an awaited cut must be
    // included before buffered updates are applied.
    for (const [id, owner] of this.#held) {
      if (!this.#current(controller)) return;
      await this.#snapshotHeldTranscript(
        id,
        () => this.#held.get(id) === owner,
        controller,
      );
    }
  }
  async #snapshotHeldTranscript(
    id: string,
    held: () => boolean,
    controller: AbortController,
  ): Promise<void> {
    if (!this.#current(controller) || !held()) return;
    try {
      const page = await this.#messages.page(
        id,
        MESSAGE_PAGE_SIZE,
        undefined,
        this.#directory(id),
        controller.signal,
      );
      if (!this.#current(controller) || !held()) return;
      const cutoff = this.#reverts.get(id);
      const facts: MessageFact[] = [];
      const open: (Omit<TranscriptAppend, "offset"> & { unaligned?: true })[] =
        [];
      for (const row of page.items) {
        const { info, parts } = row;
        if (ids.encode(info.sessionID) !== id) {
          throw new Error("Snapshot session identity mismatch");
        }
        if (cutoff && info.id >= cutoff) continue;
        this.#records.seed(row);
        const assistant = info.role === "assistant" && !info.summary;
        const fact = transcriptMessageFact(
          mapMessage(info, parts),
          parts,
          assistant ? questionStep(info, partClocks(parts)) : undefined,
        );
        facts.push(fact);
        if (!assistant || assistantSettled(info)) continue;
        for (const part of parts) {
          if (
            (part.type === "text" || part.type === "reasoning") &&
            !part.synthetic &&
            part.time?.start !== undefined && part.time.end === undefined
          ) {
            // Stock V1 persists the empty start, but not the deltas. An empty
            // pull therefore proves no alignment with this event connection.
            const unaligned = !part.text;
            const text = this.#textReports.checkpoint(
              id,
              info.id,
              part.id,
              part.text ?? "",
            );
            if (unaligned) {
              const reported = fact.parts.find(function same(value) {
                return value.id === part.id;
              });
              if (reported) reported.text = text;
            }
            open.push({
              message: info.id,
              part: part.id,
              text,
              ...(unaligned ? { unaligned: true as const } : {}),
            });
          }
        }
      }
      this.#textReports.snapshot(id, { messages: facts }, open);
    } catch (error) {
      if (!this.#current(controller)) return;
      // A failed page is not an empty cut. Keep this session suspended.
      this.diagnostic("warn", "held transcript snapshot", error);
    }
  }

  async #bootstrap(controller: AbortController): Promise<void> {
    if (!this.#current(controller)) return;
    const sink = this.#sink;
    this.#hydrated.clear();
    this.#routingSample = undefined;
    this.#unknownAppendBase.clear();
    this.#records.release();
    this.#reverts.clear();
    this.#selectionIntents.clear();
    // Transport replacement retains last-good event source. Actual instance
    // disposal retires that source at its explicit event boundary instead.
    const since = Date.now() - this.cfg.index.days * 86_400_000;
    const entries = new Map<string, IndexEntry>();
    // Catalog preparation and live publication share one cooperative budget.
    // Bounding only the final writes leaves error/attention reconciliation as
    // an inventory-sized synchronous section on reconnect.
    const budget = this.cfg.digest.publishrows;
    const slice = this.cfg.digest.slicems;
    let quota = budget;
    let until = performance.now() + slice;
    function finishRow(): Promise<void> | undefined {
      if (--quota !== 0 && performance.now() < until) return;
      return new Promise<void>(function yieldTurn(resolve) {
        setTimeout(function resume() {
          quota = budget;
          until = performance.now() + slice;
          resolve();
        }, 0);
      });
    }
    const each = async <T>(values: Iterable<T>, apply: (value: T) => void) => {
      for (const value of values) {
        if (!this.#current(controller)) return;
        apply(value);
        const pause = finishRow();
        if (pause) await pause;
      }
    };
    const connection = ++this.#connection;
    this.#completionReads.clear();
    this.#confirmedIdle.clear();
    this.#pendingPrompts.clear();
    function publishProjects(values: Parameters<typeof sink.projectSeeds>[0]) {
      sink.projectSeeds(values);
    }
    const seeds = this.#usesBackgroundIndex
      ? await this.#readProjectScope(
        controller.signal,
        undefined,
        publishProjects,
      ) ??
        { projects: [], hints: undefined }
      : undefined;
    if (seeds) sink.projectSeeds?.(seeds.projects);
    // A connected generation must refresh both the pending server queue and
    // open transcripts, which can submit a held draft as soon as it connects.
    const demanded = new Set(this.#held.keys());
    for (const entry of this.#cache.entries()) {
      if (this.#viewers.has(entry.id)) demanded.add(entry.id);
    }
    const retained = new Set([...demanded, ...this.#inventoryReferences]);
    if (seeds && retained.size) {
      await this.#rememberHydrated(retained, controller.signal, finishRow);
      if (!this.#current(controller)) return;
      for (const id of retained) {
        const entry = this.#cache.row(id);
        if (entry) entries.set(id, entry);
      }
    }
    const pendingOwners = new Set([
      ...[...this.#permissions.values()].map(function permission(value) {
        return value.request.sessionID;
      }),
      ...[...this.#questions.values()].map(function question(value) {
        return value.request.sessionID;
      }),
    ]);
    if (seeds) {
      // Reconcile already-observed activity without replaying ordinary sessions.
      // Current empty candidates prove a formerly busy session idle; unavailable
      // authority retains its previous status in the reconciliation below.
      await each(this.#cache.entries(), (entry) => {
        if (
          entry.status === "idle" && !entry.attention.error &&
          !pendingOwners.has(entry.id)
        ) return;
        entries.set(entry.id, {
          ...entry,
          status: "idle",
          retry: undefined,
        });
      });
    }
    let cursor: string | undefined;
    if (!seeds) {
      do {
        const response = await this.client.request("/experimental/session", {
          lane: "background",
          query: { limit: 200, cursor },
          signal: controller.signal,
        });
        if (!this.#current(controller)) {
          await response.body?.cancel();
          return;
        }
        const sessions = await response.json() as Session[];
        if (!this.#current(controller)) return;
        await each(sessions, (session) => {
          const entry = mapIndex(session);
          entries.set(entry.id, entry);
        });
        const next = response.headers.get("x-next-cursor") ?? undefined;
        if (next && next === cursor) {
          throw new Error("Harness session pagination did not advance");
        }
        cursor = next;
      } while (cursor);
    }
    const previousPermissions = new Map(this.#permissions);
    // A hosted instance gets historical terminal evidence through its A10 scan.
    // Standalone reads have only their local candidate and native API catalog.
    let after = "";
    const terminalParents = new Set<string>();
    while (!this.#usesBackgroundIndex) {
      if (!this.#current(controller)) return;
      let rows: IndexEntry[];
      try {
        rows = this.#db.terminals(after, budget);
      } catch (error) {
        if (!this.#current(controller)) return;
        this.diagnostic("warn", "terminal evidence unavailable", error);
        break;
      }
      if (!rows.length) break;
      await each(rows, (row) => {
        const previous = entries.get(row.id);
        if (
          !previous || previous.directory !== row.directory ||
          previous.timeCreated !== row.timeCreated
        ) return;
        if (row.parentID) terminalParents.add(row.parentID);
        // Source-proven durable completions are terminal evidence themselves.
        // They do not demand a live native instance in every historical directory.
        // Fresh work/input inventories and subscribed events remain independent.
        this.#terminals.set(
          row.id,
          latestTerminal(this.#terminals.get(row.id), row.activity),
        );
        entries.set(row.id, {
          ...row,
          ...previous,
          activity: previous?.activity,
        });
      });
      after = rows.at(-1)!.id;
    }
    const nextPermissions = new Map<string, PendingPermission>();
    const nextQuestions = new Map<string, PendingQuestion>();
    const knownQuestionDirectories = new Set<string>();
    // Native directory reads create retained instances and touch project clocks.
    // Without native scalar authority only previously observed activity is a
    // candidate. A catalog directory is never itself permission to load an instance.
    const hints = seeds ? seeds.hints : await this.#db.activityCandidates(
      since,
      this.cfg.digest.batch,
      controller.signal,
    );
    const directories = new Set<string>();
    if (hints) await each(hints, (directory) => directories.add(directory));
    else {
      await each(this.#cache.entries(), (entry) => {
        if (entry.status !== "idle" || entry.attention.error) {
          directories.add(entry.directory);
        }
      });
    }
    for (const id of this.#inventoryReferences) {
      const directory = (entries.get(id) ?? this.#cache.row(id))?.directory;
      if (directory) directories.add(directory);
    }
    for (const id of pendingOwners) {
      const directory = (entries.get(id) ?? this.#cache.row(id))?.directory;
      if (directory) directories.add(directory);
    }
    for (const pending of this.#permissions.values()) {
      if (pending.directory) directories.add(pending.directory);
    }
    for (const pending of this.#questions.values()) {
      if (pending.directory) directories.add(pending.directory);
    }
    // Native hints prioritize cold discovery; they are not authority to omit a
    // directory whose work was already observed on the preceding connection.
    for (const id of this.#liveWork.keys()) {
      const directory = this.#cache.row(id)?.directory;
      if (directory) directories.add(directory);
    }
    for (const id of demanded) {
      const directory = (entries.get(id) ?? this.#cache.row(id))
        ?.directory;
      if (directory) directories.add(directory);
    }
    await each(entries.values(), (entry) => {
      const previous = this.#cache.row(entry.id);
      entry.activityAuthority = hints
        ? "current"
        : previous
        ? "stale"
        : "unknown";
      if (!hints && previous) {
        entry.status = previous.status;
        entry.retry = previous.retry;
      }
    });
    const byDirectory = new Map<string, IndexEntry[]>();
    await each(entries.values(), (entry) => {
      const local = byDirectory.get(entry.directory) ?? [];
      local.push(entry);
      byDirectory.set(entry.directory, local);
    });
    const routing = new Set<string>(terminalParents);
    let activityInventoryCurrent = !!hints;
    const inventory = async (directory: string) => {
      const options = {
        owner: JSON.stringify(["activity", directory, this.#connection]),
        priority: "attention" as const,
        signal: controller.signal,
      };
      const read = async <
        K extends
          | "activity.status"
          | "activity.permissions"
          | "catalog.questions",
      >(kind: K) => {
        try {
          return await this.#catalogExecutor.read(kind, { directory }, options);
        } catch (error) {
          if (!this.#current(controller)) return;
          this.diagnostic(
            "warn",
            `bootstrap directory ${JSON.stringify(directory)} ${kind}`,
            error,
          );
          sink.error?.({
            code: "inventory.activity",
            message: "Could not refresh session activity and pending requests.",
          });
          return undefined;
        }
      };
      const statuses = await read("activity.status");
      const permissions = await read("activity.permissions");
      const questions = await read("catalog.questions");
      if (!this.#current(controller)) return;
      if (!statuses) activityInventoryCurrent = false;
      // Each native inventory qualifies only its own facts. A failed question
      // inventory cannot discard fresh status or permission evidence.
      if (statuses) {
        const running = new Set<string>(
          statuses.filter(({ status }) => status !== "idle").map(({ id }) =>
            id
          ),
        );
        for (const id of this.#liveWork.keys()) {
          if (
            this.#cache.row(id)?.directory === directory &&
            !running.has(id)
          ) {
            this.#liveWork.delete(id);
          }
        }
        await each(byDirectory.get(directory) ?? [], (entry) => {
          if (!running.has(entry.id)) this.#liveWork.delete(entry.id);
          this.#idle.set(entry.id, this.#connection);
          entry.status = "idle";
          entry.retry = undefined;
        });
        await each(statuses, (status) => {
          if (status.status !== "idle") {
            this.#idle.delete(status.id);
            this.#observeExecution(status.id);
          } else this.#idle.set(status.id, this.#connection);
          routing.add(status.id);
          const entry = entries.get(status.id) ??
            this.#activityEntry(status.id, directory);
          entries.set(status.id, entry);
          entry.status = status.status;
          entry.retry = status.retry;
        });
      }
      if (permissions) {
        this.#permissionInventories.set(directory, this.#connection);
        await each(permissions, (request) => {
          this.#retainPermission(request);
          routing.add(request.sessionID);
          if (!entries.has(request.sessionID)) {
            entries.set(
              request.sessionID,
              this.#activityEntry(request.sessionID, directory),
            );
          }
          nextPermissions.set(
            request.id,
            {
              directory,
              generation: this.#connection,
              fresh: true,
              request: {
                ...request,
                time: previousPermissions.get(request.id)?.request.time ??
                  request.time,
              },
            },
          );
        });
      } else {
        await each(previousPermissions, ([id, pending]) => {
          if (pending.directory === directory) {
            nextPermissions.set(id, { ...pending, fresh: false });
          }
        });
      }
      if (questions) {
        await each(questions, (request) => {
          routing.add(request.sessionID);
          if (!entries.has(request.sessionID)) {
            entries.set(
              request.sessionID,
              this.#activityEntry(request.sessionID, directory),
            );
          }
          nextQuestions.set(request.id, {
            request,
            directory,
            generation: this.#connection,
            fresh: true,
          });
        });
        knownQuestionDirectories.add(directory);
      } else {
        await each(this.#questions.values(), (pending) => {
          if (pending.directory === directory) {
            nextQuestions.set(pending.request.id, { ...pending, fresh: false });
          }
        });
      }
      await each(byDirectory.get(directory) ?? [], (entry) => {
        entry.activityAuthority = statuses && permissions && questions
          ? "current"
          : "stale";
        if (!statuses) {
          const previous = this.#cache.row(entry.id);
          if (previous) {
            entry.status = previous.status;
            entry.retry = previous.retry;
          }
        }
      });
    };
    const remaining = directories.values();
    await Promise.all(
      Array.from({ length: Math.min(1, directories.size) }, async () => {
        for (const directory of remaining) {
          if (!this.#current(controller)) return;
          await inventory(directory);
        }
      }),
    );
    if (!this.#current(controller)) return;
    this.#inventoryReferences = [];
    if (seeds) {
      // Activity inventories identify real blocked/running work independently
      // of view demand. Acquire its routing ancestry before deriving family
      // counts; placeholder entries cannot establish family membership.
      const active = [...routing];
      await this.#hydrate(active, controller.signal, false, finishRow);
      if (!this.#current(controller)) return;
      const family = function* (cache: V1SessionCache) {
        for (const id of active) {
          yield id;
          yield* cache.ancestors(id);
        }
      };
      await each(family(this.#cache), (id) => {
        const metadata = this.#cache.row(id);
        if (!metadata) return;
        const activity = entries.get(id);
        entries.set(id, {
          ...metadata,
          status: activity?.status ?? "idle",
          retry: activity?.retry,
          activityAuthority: activity?.activityAuthority ?? "current",
        });
      });
    }
    this.#errors.reconcile(new Set(entries.keys()));
    await each(entries.values(), (entry) => {
      this.#errors.register(entry.id);
      this.#errorEntry(entry);
    });
    if (!this.#current(controller)) return;
    this.#permissions = nextPermissions;
    this.#questions.reset(nextQuestions.values(), knownQuestionDirectories);
    if (!this.#current(controller)) return;
    if (this.#usesBackgroundIndex) {
      // The scoped sink reconciles catalog packets without replacing absent
      // rows. Admit terminal facts together before observing individual rows.
      let packet: IndexEntry[] = [];
      await each(entries.values(), (entry) => {
        packet.push(entry);
        if (packet.length >= Math.min(8, budget)) {
          sink.packet(packet);
          packet = [];
        }
      });
      if (packet.length && this.#current(controller)) sink.packet(packet);
    } else sink.packet([...entries.values()]);
    const inventoryBySession = new Map<
      string,
      {
        permission: ReturnType<typeof permissionFact>[];
        question: ReturnType<typeof questionFact>[];
      }
    >();
    const group = function group(id: string) {
      let value = inventoryBySession.get(id);
      if (!value) {
        inventoryBySession.set(id, value = { permission: [], question: [] });
      }
      return value;
    };
    await each(this.#permissions.values(), ({ request, fresh }) => {
      group(request.sessionID).permission.push(
        permissionFact(request, fresh),
      );
    });
    await each(this.#questions.values(), ({ request, fresh }) => {
      group(request.sessionID).question.push(
        questionFact(request, fresh),
      );
    });
    await each(entries.values(), (entry) => {
      const stream = this.#stream;
      if (!stream) return;
      for (const kind of ["permission", "question"] as const) {
        const items = group(entry.id)[kind];
        const authority = kind === "permission"
          ? this.#permissionInventories.get(entry.directory) === connection
          : knownQuestionDirectories.has(entry.directory);
        this.cfg.report.requests({
          stream,
          session: entry.id as SessionID,
          upsert: items,
          complete: {
            kind,
            ids: items.map(function id(item) {
              return item.id;
            }),
            authority:
              authority || (!!hints && !directories.has(entry.directory))
                ? "current"
                : "unknown",
          },
        });
      }
    });
    this.#reportActivityInventory(
      entries.values(),
      activityInventoryCurrent,
      controller,
    );
    sink.projectAuthority?.(hints ? "current" : "unknown");
  }
  #reportActivityInventory(
    rows: Iterable<IndexEntry>,
    current: boolean,
    controller: AbortController,
  ): void {
    const stream = this.#stream;
    if (!stream || !current || !this.#current(controller)) return;
    const activity: NonNullable<
      Parameters<OpencodeV1AdapterConfig["report"]["sessions"]>[0]["activity"]
    > = [];
    for (const row of rows) {
      if (row.status === "idle") continue;
      activity.push({
        session: row.id as SessionID,
        state: row.status === "retry" ? "retrying" : row.status,
      });
    }
    this.cfg.report.sessions({
      stream,
      activity,
      activityComplete: { authority: "current" },
    });
  }
  /** Scalar routing/activity facts for IDs outside the demanded metadata window. */
  #activityEntry(id: string, directory: string): IndexEntry {
    return this.#cache.row(id) ?? {
      id,
      directory,
      projectID: "",
      title: "",
      timeCreated: 0,
      timeUpdated: 0,
      archived: false,
      status: "idle",
      activityAuthority: "current",
      attention: {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      },
    };
  }
  #question(
    id: string,
    request?: QuestionRequest,
    directory?: string,
  ): void {
    if (request) {
      this.#questions.upsert(
        request,
        directory ?? this.#directory(request.sessionID),
      );
    } else this.#questions.remove(id);
  }
  #disposeSession(id: string): Promise<void> {
    const sink = this.#sink;
    this.#textReports.release(id);
    this.#unknownAppendBase.delete(id);
    this.#replyOutput.release(id);
    this.#pendingPrompts.delete(id);
    this.#completionReads.delete(id);
    this.#confirmedIdle.delete(id);
    this.#liveWork.delete(id);
    this.#terminals.delete(id);
    this.#terminalCandidates.delete(id);
    this.#idle.delete(id);
    this.#abortCommands(id);
    const history = this.#errors.remove(id);
    for (const [key, pending] of this.#permissions) {
      if (pending.request.sessionID !== id) continue;
      this.#permissions.delete(key);
      this.#recordPermissionChange(pending.directory, key, undefined);
      sink.requests(id, { remove: [key] });
    }
    for (const { request } of this.#questions.values()) {
      if (request.sessionID !== id) continue;
      this.#question(request.id);
    }
    this.#reverts.delete(id);
    this.#revertRecords.delete(id);
    this.#clocks.release(id);
    this.#releaseRevert(id);
    this.#selectionIntents.release(ids.decode(id));
    this.#transcript.release(id);
    return history;
  }
  /** Read the last native metadata for an accepted authority fact. */
  #metadata(id: string): IndexEntry | undefined {
    return this.#cache.row(id);
  }
  async #reportNativeRemoval(
    id: string,
    connection: number,
    metadata?: IndexEntry,
  ): Promise<void> {
    if (this.#connection !== connection || this.#retired.has(id)) return;
    this.#retired.add(id);
    this.#cache.remove(id);
    this.#failureTurns.delete(id);
    this.#failureAttempts.remove(id);
    const disposal = this.#disposeSession(id);
    this.#sink?.remove(id, metadata);
    await Promise.all([disposal, this.#retention.retire(id)]);
  }

  async #handle(event: Envelope, controller: AbortController): Promise<void> {
    try {
      await this.#event(event, controller);
    } catch (error) {
      if (this.#current(controller)) {
        this.diagnostic("warn", `harness event ${event.payload?.type}`, error);
      }
    }
  }
  async #event(event: Envelope, controller: AbortController): Promise<void> {
    if (!this.#current(controller)) return;
    const sink = this.#sink;
    const { type, properties: p } = event.payload;
    // The 1.x bridge emits both the legacy event and its durable "sync"
    // companion. The latter has syncEvent, not properties; do not apply twice.
    if (!contentEvents.has(type)) {
      this.#ignored(type);
      return;
    }
    const catalogKinds = this.catalogs.event(event);
    if (catalogKinds) {
      if (catalogKinds.includes("agents")) {
        this.cfg.report.status({ changed: ["catalogs.session.agents"] });
      }
      if (catalogKinds.includes("project") && this.#usesBackgroundIndex) {
        if (type === "project.updated" && p) {
          const update = nativeProjectMetadata(p);
          if (update) {
            sink.projectMetadata(update, "event");
            return;
          }
        }
        await this.#refreshProjectScope(controller);
      }
      return;
    }
    if (!p) throw new Error(`Malformed ${type} event: properties missing`);
    const nativeID = (type.startsWith("session.") &&
        ["session.created", "session.updated", "session.deleted"].includes(
          type,
        ))
      ? (p.info as Session)?.id
      : p.sessionID ?? (p.info as Info)?.sessionID ??
        (p.part as RawPart)?.sessionID;
    const sessionID = typeof nativeID === "string" ? ids.encode(nativeID) : "";
    if (type === "server.instance.disposed") {
      this.#textReports.release();
      this.#replyOutput.release();
      this.#transcript.invalidate();
      // Native instance disposal replaces the inventory cut, not the SSE connection.
      this.#closeReport();
      this.#stream = this.#openNativeReport(true);
      this.#abortCommands();
      this.#errors.reset();
      this.#markPermissionsUncertain();
      this.#questions.uncertain();
      this.catalogs.reset(event.directory);
      try {
        await this.#bootstrap(controller);
        await this.#snapshotHeldTranscripts(controller);
      } catch (error) {
        // A failed authoritative bootstrap remains a connection-level failure.
        this.#disconnect(controller);
        throw error;
      }
      if (this.#current(controller)) {
        sink.bootstrapComplete();
        this.#readyReader(controller);
      }
      return;
    }
    const info = p.info as Info | undefined;
    const raw = p.part as RawPart | undefined;
    // A retired session cannot reopen through a message or an activity report.
    if (
      this.#retired.has(sessionID) &&
      type !== "session.created" && type !== "session.updated" &&
      type !== "session.deleted"
    ) return;
    if (sessionID && type.startsWith("message.")) {
      this.#transcript.changed(sessionID);
      const messageID = type === "message.updated"
        ? info?.id
        : raw?.messageID ?? p.messageID;
      if (typeof messageID === "string") {
        sink.transcript(sessionID, { changed: [messageID] });
      }
    }
    if (
      sessionID && type === "message.part.updated" && raw &&
      (raw.tool === "task" && raw.state?.status === "completed" ||
        raw.type === "text" && raw.synthetic)
    ) {
      this.#observeDelivery({
        parentID: sessionID as SessionID,
        witness: { id: raw.id },
      });
    }
    if (
      sessionID &&
      (type === "message.part.removed" || type === "message.removed")
    ) {
      this.#observeDelivery({
        parentID: sessionID as SessionID,
        refresh: true,
      });
    }
    if (sessionID) {
      const turn = this.#failureTurns.get(sessionID) ?? {};
      if (info?.time?.created !== undefined) {
        turn.created = Math.max(turn.created ?? 0, info.time.created);
      }
      if (type === "message.updated" && info?.role === "user") {
        if (turn.candidate !== info.id) {
          this.#failureAttempts.retire(sessionID);
          turn.prompt = undefined;
        }
        turn.candidate = info.id;
      }
      if (
        type === "message.updated" && info?.role === "assistant" &&
        info.parentID
      ) {
        turn.prompt = info.parentID;
        this.#consumePrompt(sessionID, info.parentID, true);
      }
      if (raw && raw.messageID === turn.candidate && isPromptPart(raw)) {
        turn.prompt = raw.messageID;
      }
      if (turn.candidate || turn.prompt) {
        this.#failureTurns.set(sessionID, turn);
      }
    }
    if (
      sessionID && this.#usesBackgroundIndex &&
      (type === "permission.asked" || type === "question.asked")
    ) {
      // Pending input is mandatory demand even when no view has acquired the
      // asking session. Use the same keyed routing owner as cold inventory.
      try {
        await this.#hydrate([sessionID], controller.signal, true);
      } catch (error) {
        if (!this.#current(controller)) return;
        // Unavailable routing cannot discard an authoritative received request.
        // Retain its direct attention/actions while native metadata recovers.
        this.diagnostic("warn", "pending input routing", error);
      }
      if (!this.#current(controller) || this.#retired.has(sessionID)) return;
    }
    let entry = this.#cache.row(sessionID);
    if (
      !entry && sessionID && event.directory &&
      [
        "session.status",
        "session.idle",
        "session.error",
        "permission.asked",
        "question.asked",
      ].includes(type)
    ) {
      entry = this.#activityEntry(sessionID, event.directory);
      sink.session(entry);
    }
    if (type === "session.created" || type === "session.updated") {
      this.#catalogExecutor.invalidateSessionLists();
      if (typeof info?.id !== "string" || !info.id) {
        throw new Error(`Malformed ${type}: session id missing`);
      }
      const session = p.info as Session,
        mapped = mapIndex(session),
        old = this.#cache.row(mapped.id);
      this.#retired.delete(mapped.id);
      const previousCutoff = this.#reverts.get(mapped.id);
      if (session.revert && previousCutoff !== session.revert.messageID) {
        sink.transcript(mapped.id, {
          invalid: { kind: "tail", from: session.revert.messageID },
        });
      }
      this.#transcript.observe(session);
      this.#errors.register(mapped.id);
      if (old) {
        mapped.status = old.status;
        mapped.retry = old.retry;
        mapped.attention = old.attention;
      }
      this.#errorEntry(mapped);
      this.#sink.session(mapped);
      if (type === "session.created") {
        this.#ensureSessionRequestCoverage(
          mapped.id,
          mapped.directory,
          controller,
        );
      }
      if (type === "session.created" && this.#usesBackgroundIndex) {
        await this.#refreshProjectScope(controller, mapped.directory);
      }
      if (
        this.#viewers.has(mapped.id) &&
        (session.revert || previousCutoff) &&
        previousCutoff !== session.revert?.messageID
      ) {
        // Cutoff authority is synchronous; only its optional presentation waits.
        this.#releaseRevert(mapped.id);
        if (session.revert) {
          this.#reverts.set(mapped.id, session.revert.messageID);
        } else {
          this.#reverts.delete(mapped.id);
          this.#revertRecords.delete(mapped.id);
        }
        const local = new AbortController();
        this.#revertReads.set(mapped.id, local);
        const signal = AbortSignal.any([controller.signal, local.signal]);
        void this.#revertInfo(session, signal, "visible").then((revert) => {
          if (
            signal.aborted || !this.#current(controller) ||
            !this.#viewers.has(mapped.id) ||
            this.#revertReads.get(mapped.id) !== local
          ) return;
          sink.transcript(mapped.id, {
            state: revert?.boundaryID
              ? {
                revert: {
                  boundaryID: revert.boundaryID,
                  messageIDs: revert.messageIDs ?? [],
                  files: revert.files || [],
                  prompt: revert.prompt && historyEntryFact(revert.prompt),
                },
              }
              : { cleared: ["revert"] },
          });
        }).catch((error) => {
          if (!signal.aborted) {
            this.diagnostic("warn", "revert enrichment", error);
          }
        }).finally(() => {
          if (this.#revertReads.get(mapped.id) === local) {
            this.#revertReads.delete(mapped.id);
          }
        });
      }
      return;
    }
    if (type === "session.deleted") {
      const id = (p.info as Session).id;
      if (typeof id !== "string" || !id) {
        throw new Error("Malformed session.deleted: session id missing");
      }
      const session = ids.encode(id);
      await this.#reportNativeRemoval(
        session,
        this.#connection,
        this.#metadata(session) ?? mapIndex(p.info as Session),
      );
      if (this.#usesBackgroundIndex) {
        await this.#refreshProjectScope(
          controller,
          (p.info as Session).directory,
        );
      }
      return;
    }
    if (!sessionID) throw new Error(`Malformed ${type}: session id missing`);
    if (type === "session.status" || type === "session.idle") {
      const status: {
        type: IndexEntry["status"];
        attempt?: number;
        message?: string;
        next?: number;
        action?: Record<string, unknown>;
      } = type === "session.idle" ? { type: "idle" } : p.status as {
        type: IndexEntry["status"];
        attempt?: number;
        message?: string;
        next?: number;
      };
      if (!status || !["idle", "busy", "retry"].includes(status.type)) {
        throw new Error(`Malformed ${type}: invalid status`);
      }
      if (status.type === "retry") {
        const key = `retry:${
          event.payload.id ?? `${status.attempt}:${status.next}`
        }`;
        const previous = await this.#retention.read(sessionID, key);
        const created = previous?.created ?? Date.now();
        const message = eventRecord(
          ids.decode(sessionID),
          key,
          created,
          "session.retry",
          status,
          undefined,
          this.#failureTurns.get(sessionID)?.prompt ??
            (previous?.message?.role === "context"
              ? previous.message.runStatus?.turnID
              : undefined),
        );
        await this.#retention.retain({ id: key, sessionID, created, message });
        const turn = this.#failureTurns.get(sessionID);
        if (turn && message.runStatus?.state === "retrying") {
          turn.retryRecord = key;
        }
        if (this.#viewers.has(sessionID)) {
          sink.transcript(sessionID, messageChange(recordReference(message)));
        }
      } else if (status.type === "busy") {
        await this.#resumeRetry(sessionID);
      }
      if (status.type === "idle") {
        for (const idle of this.#boundaryIdle.get(sessionID) ?? []) {
          idle.observe();
        }
        sink.activity(sessionID, { state: "idle" });
      }
      if (entry) {
        if (status.type === "idle") this.#idle.set(sessionID, this.#connection);
        else {
          this.#idle.delete(sessionID);
          this.#completionReads.delete(sessionID);
          this.#confirmedIdle.delete(sessionID);
        }
        if (status.type === "idle") this.#liveWork.delete(sessionID);
        else this.#observeExecution(sessionID);
        entry.status = status.type as IndexEntry["status"];
        entry.activityAuthority = "current";
        entry.retry = entry.status === "retry"
          ? {
            attempt: status.attempt!,
            message: status.message!,
            next: status.next!,
          }
          : undefined;
      }
      // Index reads are detached values: commit status before the error owner
      // publishes its independent clear observation against that same record.
      if (entry) sink.session(entry);
      if (status.type === "busy") this.#errors.clear(sessionID);
      if (status.type === "idle") {
        this.#confirmCompletion(sessionID);
      }
      return;
    }
    if (type === "session.error") {
      if (!this.#errors.accepts(sessionID)) return;
      if (this.#failureAttempts.replay(sessionID, event.payload.id)) return;
      const error = p.error as Info["error"];
      if (error?.name === "MessageAbortedError") {
        sink.activity(sessionID, { state: "ended", outcome: "aborted" });
      }
      // Native cancellation belongs to NT4's Interrupted record, not a failed
      // submission/execution. Keep its existing independent diagnostic channel.
      if (error?.name === "MessageAbortedError") {
        this.#failureAttempts.retire(sessionID);
        this.#errors.native(sessionID, {
          message: error.data?.message || "Execution interrupted.",
          kind: error.name,
        }, event.payload.id);
        return;
      }
      const failure = {
        code: "native.execution",
        retry: "none" as const,
        diagnosticID: this.#failureTurns.get(sessionID)?.prompt
          ? `execution:${this.#failureTurns.get(sessionID)!.prompt}`
          : event.payload.id
          ? `execution:${event.payload.id}`
          : crypto.randomUUID(),
        facts: {
          ...this.client.failureFacts(error),
          actionLabel: "Running session",
          origin: (await this.#retention.read(
            sessionID,
            `submission:${this.#failureTurns.get(sessionID)?.prompt}`,
          ))?.request?.origin as
            | Operation["origin"]
            | undefined,
          target: { sessionID, label: entry?.title },
          outcome: "rejected" as const,
        },
      };
      const recordID = this.#failureAttempts.native(
        sessionID,
        failure.facts.reason ?? "Native operation failed",
        `request:failure:${failure.diagnosticID}`,
        event.payload.id,
      );
      // Overflow may request a compaction and continue. The assistant header,
      // not this notification, distinguishes disabled compaction.
      const terminal = error?.name !== "ContextOverflowError";
      const message = requestFailureRecord(
        sessionID,
        failure,
        await this.#failureCreated(sessionID, recordID),
        this.#failureTurns.get(sessionID)?.prompt,
        recordID,
        terminal,
      );
      const previous = await this.#retention.read(sessionID, message.id);
      const priorPart = previous?.message?.parts.find((part) =>
        part.kind === "external" && part.publicFailure
      );
      const priorFailure = priorPart?.kind === "external"
        ? priorPart.publicFailure
        : undefined;
      const priorReason = priorFailure?.facts?.reason,
        nextReason = failure.facts.reason;
      // Stock getModel and promptAsync report the same failed turn twice. The
      // native cause stays diagnostic; identical readable facts enrich one row.
      const reason = priorReason && nextReason?.includes(priorReason)
        ? priorReason
        : [...new Set([priorReason, nextReason].filter(Boolean))].join("\n");
      const retained = requestFailureRecord(
        sessionID,
        {
          ...failure,
          diagnosticID: priorFailure?.diagnosticID ?? failure.diagnosticID,
          facts: {
            ...priorFailure?.facts,
            ...failure.facts,
            origin: priorFailure?.facts?.origin ?? failure.facts.origin,
            reason,
          },
        },
        previous?.created ?? message.time.created,
        previous?.message ? previous.message.replyTo : message.replyTo,
        recordID,
        terminal,
      );
      const retainedPart = retained.parts[0];
      const retainedFailure = retainedPart.kind === "external"
        ? retainedPart.publicFailure
        : undefined;
      await this.#retention.retain({
        id: message.id,
        sessionID,
        created: previous?.created ?? message.time.created,
        message: retained,
      });
      if (this.#viewers.has(sessionID)) {
        sink.transcript(sessionID, messageChange(retained));
      }
      this.#errors.native(sessionID, {
        failure: retainedFailure,
        message: failure.facts.reason ?? "Native operation failed",
        ...(error?.name ? { kind: error.name } : {}),
        ...(error?.data?.ref ? { ref: error.data.ref } : {}),
      }, event.payload.id);
      return;
    }
    if (type === "permission.asked") {
      const request = p as unknown as RawPermission;
      if (typeof request.id !== "string" || !request.id) {
        throw new Error("Malformed permission.asked: request id missing");
      }
      const before = this.#permissions.get(request.id);
      const time = before?.request.time ?? Date.now();
      const mapped = mapPermission(request, time);
      const previous = before?.request.sessionID;
      const entry: PendingPermission = {
        request: mapped,
        directory: event.directory,
        generation: this.#connection,
        fresh: true,
        tool: request.tool,
      };
      this.#permissions.set(request.id, entry);
      if (before && before.directory !== event.directory) {
        this.#recordPermissionChange(before.directory, request.id, undefined);
      }
      this.#recordPermissionChange(event.directory, request.id, entry);
      if (previous !== sessionID) {
        if (previous) {
          sink.requests(previous, { remove: [request.id] });
        }
      }
      sink.requests(sessionID, { upsert: [permissionFact(mapped, true)] });
      await this.#errors.retainHistory(
        sessionID,
        `permission.ask:${request.id}`,
        () =>
          this.#retention.retainObservation(
            sessionID,
            `permission:${request.id}`,
            p,
            time,
            true,
          ),
      );
      return;
    }
    if (type === "permission.replied") {
      const id = String(p.requestID);
      const previous = this.#permissions.get(id);
      this.#permissions.delete(id);
      this.#recordPermissionChange(previous?.directory, id, undefined);
      const owner = previous?.request.sessionID ?? sessionID;
      sink.requests(owner, { remove: [id] });
      const key = `permission:${String(p.requestID)}`;
      await this.#errors.retainHistory(sessionID, key, async () => {
        const retained = await this.#retention.read(sessionID, key);
        const created = retained?.created ?? Date.now();
        const message = eventRecord(
          ids.decode(sessionID),
          key,
          created,
          type,
          p,
          retained?.request,
        );
        await this.#retention.retain({
          id: key,
          sessionID,
          created,
          request: retained?.request,
          message,
        });
        if (this.#viewers.has(sessionID)) {
          sink.transcript(sessionID, messageChange(recordReference(message)));
        }
      });
      return;
    }
    if (type === "question.asked") {
      if (typeof p.id !== "string" || !p.id) {
        throw new Error("Malformed question.asked: request id missing");
      }
      const request = mapQuestion(p as unknown as RawQuestion);
      this.#question(String(p.id), request, event.directory);
      const created = Date.now();
      await this.#errors.retainHistory(
        sessionID,
        `question.ask:${String(p.id)}`,
        () =>
          this.#retention.retainObservation(
            sessionID,
            `question:${String(p.id)}`,
            p,
            created,
            true,
          ),
      );
      return;
    }
    if (type === "question.replied" || type === "question.rejected") {
      this.#question(String(p.requestID));
      const key = `question:${String(p.requestID)}`;
      await this.#errors.retainHistory(sessionID, key, async () => {
        const retained = await this.#retention.read(sessionID, key);
        const created = retained?.created ?? Date.now();
        const message = eventRecord(
          ids.decode(sessionID),
          key,
          created,
          type,
          p,
          retained?.request,
        );
        await this.#retention.retain({
          id: key,
          sessionID,
          created,
          request: retained?.request,
          message,
        });
        if (this.#viewers.has(sessionID)) {
          sink.transcript(sessionID, messageChange(recordReference(message)));
        }
      });
      return;
    }
    const cutoff = this.#reverts.get(sessionID),
      messageID = info?.id || raw?.messageID || String(p.messageID || "");
    if (cutoff && messageID && messageID >= cutoff) return;
    if (
      type === "message.updated" && info?.role === "assistant" &&
      !assistantSettled(info)
    ) {
      this.#replyOutput.open(sessionID, info.id);
      sink.activity(sessionID, {
        state: "busy",
        reply: info.id,
        at: info.time.created,
      });
    }
    const completedOutput =
      type === "message.updated" && info?.role === "assistant" &&
        assistantSettled(info)
        ? this.#replyOutput.end(sessionID, info.id)
        : undefined;
    if (
      type === "message.updated" && info?.role === "assistant" &&
      assistantSettled(info)
    ) {
      sink.activity(sessionID, {
        state: "ended",
        reply: info.id,
        at: info.time.completed,
      });
      this.#textReports.release(sessionID, info.id);
      this.#replyOutput.release(sessionID, info.id);
    }
    if (type === "message.updated" && info) {
      this.#clocks.release(sessionID, info.id);
    }
    if (type === "message.part.delta") {
      this.#clocks.release(sessionID, String(p.messageID));
    }
    if (
      type === "message.updated" && info?.role === "assistant" &&
      terminalToken(info) > 0
    ) {
      this.#terminalCandidates.set(
        sessionID,
        latestTerminal(
          this.#terminalCandidates.get(sessionID),
          { ...terminalFacts(info), terminalOrigin: "live" },
        ),
      );
      const parent = this.#cache.row(sessionID)?.parentID;
      if (parent) {
        this.#observeDelivery({ parentID: parent as SessionID, refresh: true });
      }
      const current = this.#cache.row(sessionID) ??
        (event.directory
          ? this.#activityEntry(sessionID, event.directory)
          : undefined);
      if (current) {
        current.timeUpdated = Math.max(
          current.timeUpdated,
          terminalToken(info),
        );
        sink.session(current);
        this.#confirmCompletion(sessionID);
      }
    }
    if (type === "message.removed") {
      this.#textReports.release(sessionID, String(p.messageID));
      this.#replyOutput.release(sessionID, String(p.messageID));
      this.#records.remove(ids.decode(sessionID), String(p.messageID));
      this.#clocks.release(sessionID, String(p.messageID));
      this.#selectionIntents.release(ids.decode(sessionID));
    }
    if (type === "message.part.removed") {
      this.#replyOutput.release(
        sessionID,
        String(p.messageID),
        String(p.partID),
      );
      this.#textReports.release(
        sessionID,
        String(p.messageID),
        String(p.partID),
      );
      this.#records.remove(
        ids.decode(sessionID),
        String(p.messageID),
        String(p.partID),
      );
      this.#clocks.release(sessionID, String(p.messageID));
    }
    const record = type === "message.part.updated" && raw &&
        this.#viewers.has(sessionID)
      ? this.#records.part(raw)
      : undefined;
    let reportedText = false;
    if (type === "message.part.updated" && raw) {
      this.#clocks.release(sessionID, raw.messageID);
      if (
        raw.type === "tool" ||
        ((raw.type === "text" || raw.type === "reasoning") &&
          raw.time?.start !== undefined)
      ) {
        const observed = Date.now();
        const end = raw.type === "tool" ? raw.state?.time?.end : raw.time?.end;
        this.#replyOutput.observe(
          sessionID,
          raw.messageID,
          raw.id,
          observed,
          end,
        );
      }
      if (
        (raw.type === "text" || raw.type === "reasoning") &&
        !raw.synthetic && record?.info.role !== "user" &&
        !record?.info.summary &&
        raw.time?.start !== undefined && raw.time.end === undefined
      ) {
        this.#textReports.start(
          sessionID,
          raw.messageID,
          transcriptPartFact(mapStreamingShell(raw)),
          raw.text || "",
        );
        reportedText = true;
      } else if (
        (raw.type === "text" || raw.type === "reasoning") &&
        !raw.synthetic && record?.info.role !== "user" &&
        !record?.info.summary &&
        raw.time?.end !== undefined
      ) {
        this.#textReports.end(
          sessionID,
          raw.messageID,
          transcriptPartFact(mapPart(raw), raw),
          raw.text || "",
        );
        reportedText = true;
      } else this.#textReports.release(sessionID, raw.messageID, raw.id);
    }
    if (
      type === "message.part.delta" && p.field === "text" &&
      !this.#records.get(ids.decode(sessionID), String(p.messageID))?.parts
        .some((part) =>
          part.id === p.partID && (part.synthetic || part.time === undefined)
        ) &&
      this.#textReports.append(
        sessionID,
        String(p.messageID),
        String(p.partID),
        String(p.delta),
      )
    ) return;
    if (!this.#viewers.has(sessionID)) {
      if (type === "message.removed") {
        sink.transcript(sessionID, {
          remove: { messages: [String(p.messageID)] },
        });
      } else if (type === "message.part.removed") {
        sink.transcript(sessionID, {
          remove: {
            parts: [{ message: String(p.messageID), part: String(p.partID) }],
          },
        });
      } else if (type === "message.part.updated" && raw && !reportedText) {
        sink.transcript(
          sessionID,
          partChange(raw.messageID, mapPart(raw), raw),
        );
      }
      return;
    }
    const report = (change: Parameters<Publication["transcript"]>[1]) => {
      if (this.#current(controller) && this.#viewers.has(sessionID)) {
        sink.transcript(sessionID, change);
      }
    };
    switch (type) {
      case "message.updated":
        {
          this.#selectionIntents.header(info!);
          const native = this.#records.header(info!);
          const message = mapMessage(
            info!,
            info!.role === "user" || info!.summary ? native.parts : [],
            completedOutput ?? this.#replyOutput.time(sessionID, info!.id),
            undefined,
            native.parts,
          );
          if (!this.#current(controller)) return;
          const boundaries = message.role === "assistant" ? message.parts : [];
          report(messageChange(
            message.role === "assistant" ? { ...message, parts: [] } : message,
            native.parts,
          ));
          if (
            message.role === "assistant" &&
            this.#transcript.questionEdge(sessionID, message.replyTo)
          ) {
            report({ metadataIncomplete: true });
          }
          for (const part of boundaries) {
            report(partChange(message.id, part));
          }
          if (
            message.role === "assistant" &&
            isAssistantTerminal(message) &&
            completedOutput === undefined &&
            !this.#unknownAppendBase.has(sessionID)
          ) {
            const messageID = message.id;
            this.#clocks.request(
              sessionID,
              messageID,
              controller.signal,
              (lastOutput) => {
                if (this.#current(controller) && this.#viewers.has(sessionID)) {
                  report({ clocks: [{ message: messageID, lastOutput }] });
                }
              },
            );
          }
        }
        break;
      case "message.removed":
        report({ remove: { messages: [String(p.messageID)] } });
        break;
      case "message.part.updated": {
        if (!raw) break;
        // Every live part reaches the selection owner, including the synthetic
        // approval part inside plan_exit's agent-bearing user record.
        const intent = this.#selectionIntents.part(raw);
        if (record && (record.info.role === "user" || record.info.summary)) {
          report(
            messageChange(mapMessage(record.info, record.parts), record.parts),
          );
          break;
        }
        if (reportedText) break;
        const part = mapPart(raw);
        if (part.call && intent) part.call.selectionIntent = intent;
        const lastOutput = this.#replyOutput.time(sessionID, raw.messageID);
        report(partChange(raw.messageID, part, raw, lastOutput));
        if (
          raw.tool === "question" && raw.state?.status !== "pending" &&
          this.#transcript.questionEdge(
            sessionID,
            record?.info.parentID ?? undefined,
            true,
          )
        ) {
          report({ metadataIncomplete: true });
        }
        break;
      }
      case "message.part.delta": {
        const id = String(p.partID);
        const changed = this.#records.delta(
          ids.decode(sessionID),
          String(p.messageID),
          id,
          String(p.field),
          String(p.delta),
        );
        if (changed) {
          const { message: record, part: raw } = changed;
          if (record.info.role === "user" || record.info.summary) {
            report(
              messageChange(
                mapMessage(record.info, record.parts),
                record.parts,
              ),
            );
          } else {
            report(partChange(raw.messageID, mapPart(raw), raw));
          }
          break;
        }
        if (
          p.field !== "text" || !this.#textReports.append(
            sessionID,
            String(p.messageID),
            id,
            String(p.delta),
          )
        ) {
          this.#unknownAppendBase.add(sessionID);
          sink.transcript(sessionID, {
            repair: [{ message: String(p.messageID), part: id }],
          });
        }
        break;
      }
      case "message.part.removed":
        report({
          remove: {
            parts: [{ message: String(p.messageID), part: String(p.partID) }],
          },
        });
        {
          const record = this.#records.get(
            ids.decode(sessionID),
            String(p.messageID),
          );
          if (record && (record.info.role === "user" || record.info.summary)) {
            report(
              messageChange(
                mapMessage(record.info, record.parts),
                record.parts,
              ),
            );
          }
        }
        break;
      case "todo.updated":
        report({
          state: {
            todos: (p.todos as TodoFact[]).map((todo) => ({
              content: todo.content,
              status: todo.status,
              priority: todo.priority,
            })),
          },
        });
        break;
      case "session.diff":
        report({ state: { diff: mapDiffs(p.diff as RawDiff[]) } });
        break;
      default:
        this.#ignored(type);
    }
  }
}
