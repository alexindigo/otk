// SPDX-License-Identifier: LGPL-3.0-only
import { projectEditor } from "./project-edit.ts";
import { nativeProjectMetadata } from "./project-presentation.ts";
import { DeliveryBackfill, DeliveryJoin, reviewActivity } from "@otk/harness";
import {
  type DiagnosticSink,
  errorMessage,
  isAssistantTerminal,
  isCancellation,
  latestTerminal,
  MESSAGE_PAGE_SIZE,
  normalizeError,
  OperationFailure,
  sourceAt,
  type TerminalEvidence,
} from "@otk/protocol";
import type { AgentColor, ContentOp, RevertInfo, Todo } from "@otk/protocol";
import type { SessionMetadata as IndexEntry } from "@otk/protocol";
import type {
  Call,
  MessageFact,
  NativeProjectListResult,
  ReportedCapabilityName,
  SessionFact,
  SessionID,
  SessionsLiveInput,
  SessionsLiveOutcomesResult,
  StreamID,
  TranscriptAppend,
} from "@otk/contract";
import { harnessDb, type OpencodeV1AdapterConfig } from "./config.ts";
import { opencodeV1SessionID as ids } from "./ids.ts";
import { parseDiff } from "@otk/content";
import {
  type Capabilities,
  CapabilityRegistry,
  type DigestPort,
  EventRefresh,
  type Harness,
  type HarnessCore,
  HarnessError,
  type HarnessSink,
  type TranscriptIngress,
} from "@otk/harness";
import { Client, HttpFailure, NativeRequestFailure } from "./client.ts";
import { type ErrorRequest, SessionErrors } from "./errors.ts";
import { FailureAttempts } from "./failure-attempts.ts";
import {
  sessionAncestors,
  sessionErrorMessage,
  type SessionErrorState,
} from "@otk/protocol";
import { BootstrapDb } from "./db.ts";
import { terminalFacts, terminalToken } from "./db-hints.ts";
import { History } from "./history.ts";
import {
  applyStartupChunks,
  imageReads,
  runServingTurn,
  StartupTerminalOrder,
} from "@otk/harness";
import { consumeEvents } from "./events.ts";
import {
  assistantSettled,
  deriveMessage,
  mapDiffs,
  mapIndex,
  mapMessage,
  mapPart,
  mapSession,
  mapStreamingShell,
  referencePart,
} from "./map.ts";
import { MessageClocks } from "./message-clocks.ts";
import {
  eventRecord,
  isPromptPart,
  parseSourceRef,
  RecordProjection,
  recordReference,
  sourceFailure,
} from "./records.ts";
import { V1RecordRetention } from "./record-retention.ts";
import { requestFailureRecord } from "./request-failure.ts";
import { SelectionIntents } from "./selection-intent.ts";
import { messageOutput } from "./message-clock.ts";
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
import { TaskProgress } from "./tasks.ts";
import { prompt, v1PromptDelivery } from "./prompt.ts";
import { submissionID } from "./submission-id.ts";
import { files } from "./files.ts";
import { mapQuestion, questions } from "./questions.ts";
import { sessions } from "./sessions.ts";
import { AgentColors, agents } from "./agents.ts";
import { modelCatalogOrigin, models } from "./models.ts";
import { usage } from "./usage.ts";
import { resources } from "./resources.ts";
import { commands } from "./commands.ts";
import { type Launch, shell } from "./shell.ts";
import { type PendingPermission, permissions } from "./permissions.ts";
import { restore, revert } from "./revert.ts";
import { BoundaryIdle } from "./boundary-idle.ts";
import { historyEntry } from "./history.ts";
import { sessionActions } from "./session-actions.ts";
import { sessionDirectory } from "./directory.ts";
import { Messages } from "./messages.ts";
import { MessageRecovery } from "./recovery.ts";
import { connectionPublication } from "./publication.ts";
import { NativeTextReports } from "./transcript-reports.ts";
import {
  transcriptMessageFact,
  transcriptPartFact,
} from "./transcript-facts.ts";
import { partClocks, questionStep } from "./turn-timing.ts";
import {
  permissionFact,
  projectFacts,
  questionFact,
  sessionFact,
  sessionReadFact,
} from "./report-facts.ts";
import { V1SessionCache } from "./session-cache.ts";
import { Transcript } from "./transcript.ts";
import { catalogEventTypes, DirectoryCatalogs } from "./catalogs.ts";
import { CatalogExecutor } from "./catalog-executor.ts";
import { type PendingQuestion, PendingQuestions } from "./pending-questions.ts";
const BOOTSTRAP_EVENT_LIMIT = 128;
const BOOTSTRAP_TEXT_BUDGET = 4 * 1024 * 1024;

type ObservedExecution = { key: string; generation: number; startedAt: number };
type Publication = ReturnType<typeof connectionPublication>;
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
export class OpencodeV1Adapter implements Harness {
  #retention = new V1RecordRetention();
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
  storage(storage: import("@otk/harness").PluginStorage): void {
    this.#retention.bind(storage);
  }
  catalogSnapshots: NonNullable<Harness["catalogSnapshots"]> = (snapshots) => {
    this.catalogs.bindSnapshots(snapshots);
  };
  readonly core: HarnessCore;
  readonly capabilities: Readonly<Capabilities>;
  readonly warmSelectedModels?: Harness["warmSelectedModels"];
  readonly kind = "opencode-v1";
  version = "unknown";
  readonly client: Client;
  #sink!: Publication;
  #textReports = new NativeTextReports((session, facts) => {
    this.#sink?.transcript(session, facts);
  });
  #target!: HarnessSink;
  readonly #cache = new V1SessionCache();
  #stream?: StreamID;
  #permissions = new Map<string, PendingPermission>();
  #questions: PendingQuestions;
  readonly catalogs: DirectoryCatalogs;
  #catalogExecutor?: CatalogExecutor;
  #catalogReads: import("@otk/harness").ProviderReadPort;
  #clocks: MessageClocks;
  #selectionIntents = new SelectionIntents();
  #revertReads = new Map<string, AbortController>();
  #revertRecords = new Map<string, {
    boundaryID: string;
    record: Promise<RevertInfo>;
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
      (!!this.#cache.row(id) || this.publication.subscribed(id)),
    (id) =>
      this.#stopped ? undefined : this.#cache.row(id)?.attention.errorState,
  );
  #controller?: AbortController;
  #run?: { controller: AbortController; task: Promise<void> };
  #stopping?: Promise<void>;
  #watchdogTimers?: WatchdogTimers;
  #db: BootstrapDb;
  #history: History;
  #tasks: TaskProgress;
  #helperObservation?: () => void;
  #messages: Messages;
  #colors: AgentColors;
  #transcript: Transcript;
  #recovery: MessageRecovery;
  #records: RecordProjection;
  #reverts = new Map<string, string>();
  #connection = 0;
  #digestRevision = 0;
  #recoveryRevision = 0;
  #retired = new Set<string>();
  #hydrated = new Set<string>();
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
    readonly publication: TranscriptIngress,
    fetcher = fetch,
    readonly digest?: DigestPort,
    readonly diagnostic: DiagnosticSink = () => {},
    watchdogTimers?: WatchdogTimers,
  ) {
    this.#watchdogTimers = watchdogTimers;
    this.#records = new RecordProjection(cfg.messages);
    this.client = new Client(
      cfg.harness,
      fetcher,
      undefined,
      digest?.admission
        ? (signal, lane) => digest.admission!(signal, lane)
        : !digest
        ? (signal, lane) => this.#catalogExecutor!.admission(signal, lane)
        : undefined,
    );
    this.#questions = new PendingQuestions(
      cfg.catalogs.pending,
      (before, after) => {
        if (before && before.request.id !== after?.request.id) {
          this.#questionFresh.delete(before.request.id);
        }
        if (after) this.#questionFresh.set(after.request.id, this.#connection);
        const old = before?.request.sessionID, next = after?.request.sessionID;
        if (old && old !== next) {
          this.#sink?.content(old, {
            op: "question.remove",
            sessionID: old,
            requestID: before!.request.id,
          });
        }
        if (after) {
          this.#sink?.content(after.request.sessionID, {
            op: "question.upsert",
            request: after.request,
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
            this.#retention.observe(
              request.sessionID,
              `question:${request.id}`,
              { ...request },
              Date.now(),
            ),
        ).catch((error) =>
          this.diagnostic("warn", "pending question history", error)
        ),
    );
    const catalogReads = digest ??
      (this.#catalogExecutor = new CatalogExecutor(
        cfg,
        cfg.digest,
        cfg.catalogs.concurrency,
        cfg.catalogs.statconcurrency,
        fetcher,
        (id) => this.#directory(id),
      ));
    this.#catalogReads = catalogReads;
    this.#clocks = new MessageClocks(
      catalogReads,
      cfg.messages.recoverypending,
      (id) => {
        if (!this.#stopped && this.publication.subscribed(id)) {
          this.#sink.content(
            id,
            { op: "stream.reconcile" },
          );
        }
      },
      (error) => this.diagnostic("warn", "message clock", error),
    );
    this.catalogs = new DirectoryCatalogs(catalogReads, {
      pending: cfg.catalogs.pending,
      requestms: cfg.harness.requestms,
      questions: this.#questions,
      watchFiles: true,
      diagnostic: (error) =>
        this.diagnostic("warn", "directory catalog", error),
    });
    if (modelCatalogOrigin(cfg.harness)) {
      this.warmSelectedModels = (id, directory) => {
        // The shared index can store other providers' qualified IDs.
        if (!ids.owns(id) || this.#stopped) return;
        return this.catalogs.warmModels(directory);
      };
    }
    this.#db = new BootstrapDb(harnessDb(cfg), this.diagnostic);
    this.#history = new History(catalogReads, cfg.attachments, this.diagnostic);
    this.#messages = new Messages(this.client, (id) => this.#directory(id));
    this.#colors = new AgentColors(
      this.client,
      (colors, sessions) => {
        const controller = this.#controller;
        if (!controller || !this.#current(controller)) return;
        for (const [id, owner] of sessions) {
          if (owner === controller && this.publication.subscribed(id)) {
            this.#sink.content(id, {
              op: "agent.colors",
              colors: Object.fromEntries(colors),
            });
          }
        }
      },
      () => this.#controller,
      this.catalogs,
      this.diagnostic,
    );
    this.#recovery = new MessageRecovery({
      concurrency: cfg.messages.recoveryconcurrency,
      pending: cfg.messages.recoverypending,
      wanted: (id) => this.publication.subscribed(id),
      read: (session, message, signal) =>
        this.#messages.get(session, message, signal),
      emit: (session, snapshot, parts, _generation, terminal) => {
        if (this.#stopped || !this.publication.subscribed(session)) return;
        const cutoff = this.#reverts.get(session);
        if (cutoff && snapshot.info.id >= cutoff) return;
        if (ids.encode(snapshot.info.sessionID) !== session) {
          throw new Error("Recovery session identity mismatch");
        }
        this.#records.seed(snapshot);
        if (snapshot.info.role === "user" || snapshot.info.summary === true) {
          this.#sink.content(session, {
            op: "message.upsert",
            message: mapMessage(snapshot.info, snapshot.parts),
          }, snapshot.parts);
          return;
        }
        // A point read may discover the header for the first time. Publish it
        // before its parts; HTTP observations never advance native output clocks.
        const message = mapMessage(
          snapshot.info,
          [],
          messageOutput(snapshot.parts).lastOutput ?? undefined,
          mapPart,
          snapshot.parts,
        );
        this.#sink.content(session, {
          op: "message.upsert",
          message: { ...message, parts: [] },
        });
        for (const part of message.parts) {
          this.#sink.content(session, {
            op: "part.upsert",
            messageID: message.id,
            part,
          });
        }
        for (const raw of snapshot.parts) {
          if (!parts.has(raw.id)) continue;
          const part = mapPart(raw);
          if (
            (part.kind === "text" || part.kind === "reasoning") &&
            (terminal || isAssistantTerminal(message) ||
              raw.time?.end !== undefined)
          ) {
            this.#textReports.end(
              session,
              snapshot.info.id,
              transcriptPartFact(part, raw),
              raw.text ?? "",
            );
          } else {
            this.#sink.content(session, {
              op: "part.upsert",
              messageID: snapshot.info.id,
              part,
            }, [raw]);
          }
          if (!terminal && raw.time?.end !== undefined) {
            this.#recovery.part(snapshot.info.id, raw.id, session);
          }
        }
        if (!terminal && isAssistantTerminal(message)) {
          this.#recovery.message(snapshot.info.id, session);
        }
      },
      state: (session, messageID, partID, generation, state) => {
        if (!this.#stopped && this.publication.subscribed(session)) {
          this.#sink.content(session, {
            op: "stream.recovery",
            messageID,
            partID,
            generation,
            state,
          });
        }
      },
      reconcile: (session) => {
        if (!this.#stopped && this.publication.subscribed(session)) {
          this.#sink.content(session, { op: "stream.reconcile" });
        }
      },
      failed: (error) => this.diagnostic("warn", "message recovery", error),
    });
    this.#tasks = new TaskProgress({
      peek: (id) => this.cfg.digestReadback?.helper(id),
      ...(digest
        ? {
          request: (id: string) =>
            digest.observe(this.#connection, [{
              sessionID: id,
              revision: ++this.#digestRevision,
              reason: "helper-hint",
            }]),
        }
        : {}),
      subscribed: (id) => this.publication.subscribed(id),
      emit: (parent, event) => {
        const cutoff = this.#reverts.get(parent);
        if (
          !this.#stopped &&
          (!cutoff || !("messageID" in event) || !event.messageID ||
            event.messageID < cutoff)
        ) this.#sink.content(parent, event);
      },
    });
    const directory = sessionDirectory(
      (id) => this.#directory(id),
      (id, signal, priority) =>
        this.client.json<Session>(
          `/session/${encodeURIComponent(ids.decode(id))}`,
          {
            lane: priority === "background" ? "background" : "interactive",
            signal,
          },
        ),
      digest
        ? (wanted, signal, priority = "user", purpose) =>
          this.#readIdentities(digest, wanted, priority, signal, purpose)
        : undefined,
    );
    const version = () => this.version;
    this.#transcript = new Transcript({
      publication,
      invalidated: (value) => this.#sink.invalidate(value),
      retire: (id) => {
        this.#tasks.release(id);
        this.#recovery.release(id);
        this.#clocks.release(id);
        this.#records.release(id === undefined ? undefined : ids.decode(id));
        if (id === undefined) this.#selectionIntents.clear();
        else this.#selectionIntents.release(ids.decode(id));
        this.#releaseRevert(id);
      },
      recovering: (id) => this.#recovery.snapshot(id),
      scopedRecovery: (id) => this.#recovery.scoped(id),
      reconciled: (id, messageID, partID) => {
        if (partID === undefined) this.#recovery.message(messageID, id);
        else this.#recovery.part(messageID, partID, id);
      },
      reader: this.#messages,
      policy: cfg.messages,
      requested: () => this.#catalogExecutor?.requested(),
      prefetch: (input, signal) =>
        this.#catalogReads.read("opcv1.message.prefetch", input, {
          owner: `message-prefetch:${crypto.randomUUID()}`,
          priority: "background",
          optional: true,
          signal,
        }),
      raw: (id, signal, foreground) =>
        this.client.json<Session>(
          `/session/${encodeURIComponent(ids.decode(id))}`,
          {
            lane: foreground ? "control" : "interactive",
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
      metadata: digest
        ? (id, turns, signal, cutoff, foreground) =>
          digest.transcriptMetadata(
            id,
            turns,
            signal,
            cutoff,
            undefined,
            foreground,
          )
        : undefined,
      requestCoverage: digest?.requestTranscriptCoverage?.bind(digest),
      decorate: (message, raw, directory, snapshot) => {
        if (!snapshot && this.publication.subscribed(message.sessionID)) {
          this.#records.seed(raw);
        }
        const colors = this.#colors.peek(
          directory,
          !snapshot && this.publication.subscribed(message.sessionID)
            ? message.sessionID
            : undefined,
        );
        if (message.role !== "context" && message.agent !== undefined) {
          message.agentColor = colors?.get(message.agent);
        }
        if (snapshot) return message;
        for (const [i, part] of raw.parts.entries()) {
          if (part.type === "tool" && part.tool === "task") {
            message.parts[i] = referencePart({
              kind: "tool",
              id: part.id,
              call: this.#tasks.shape(part),
            }, part.messageID);
          }
        }
        return message;
      },
      summaries: (id, turns) => {
        const known = this.cfg.digestReadback?.turns(id);
        return Object.fromEntries(
          turns.filter((turn) => known?.[turn]).map((
            turn,
          ) => [turn, known![turn]]),
        );
      },
      retained: (id, before, limit) =>
        this.#retention.page(id, before, limit).map(recordReference),
    });
    this.core = sessions(
      this.client,
      directory,
      {
        kind: this.kind,
        get version() {
          return version();
        },
        start: (sink) => this.#start(sink),
        stop: () => this.#stop(),
        subscriptions: (id, count, resumed) =>
          this.#subscriptions(id, count, resumed),
        resumeTranscript: (id, from) => this.publication.replay.since(id, from),
      },
      this.#transcript,
      async (input, signal) => {
        const handoff = this.#nativeResult(signal);
        const value = await this.#catalogReads.read("sessions.list", input, {
          owner: `session-list:${crypto.randomUUID()}`,
          priority: "user",
          signal,
        });
        for (const entry of value.items) {
          await handoff.publish(entry, () => {
            const current = this.#cache.row(entry.id);
            handoff.sink?.session(
              current
                ? {
                  ...entry,
                  status: current.status,
                  retry: current.retry,
                  attention: current.attention,
                }
                : entry,
            );
          });
        }
        handoff.requireCurrent();
        return value;
      },
      (id, signal) => this.#destinationSession(id, signal),
    );
    const listMessages = this.core.listMessages.bind(this.core);
    this.core.listMessages = async (id, input, signal) => {
      if (input.retryRecovery) this.#recovery.retry(id);
      await this.#errors.retryHistory(id);
      return await listMessages(id, input, signal);
    };
    this.core.hydrate = async (
      wanted,
      signal = new AbortController().signal,
    ) => {
      const handoff = this.#nativeResult(signal);
      const remaining = new Set(wanted);
      const done = new Set<string>();
      while (remaining.size) {
        signal.throwIfAborted();
        const keys = [...remaining].filter((id) => !done.has(id));
        remaining.clear();
        if (!keys.length) break;
        const missing = keys.filter((id) => !this.#hydrated.has(id));
        if (missing.length && digest?.hydrate) {
          await digest.hydrate(missing, signal);
          signal.throwIfAborted();
          this.#rememberHydrated(missing);
        } else if (missing.length) {
          for (const id of missing) {
            const raw = await this.client.json<Session>(
              `/session/${encodeURIComponent(ids.decode(id))}`,
              { lane: "interactive", signal },
            );
            const metadata = mapIndex(raw),
              current = this.#cache.row(id);
            await handoff.publish(metadata, () => {
              handoff.sink?.session(
                current
                  ? {
                    ...metadata,
                    status: current.status,
                    attention: current.attention,
                  }
                  : metadata,
              );
            });
          }
        }
        handoff.requireCurrent();
        for (const id of keys) {
          done.add(id);
          if (this.#cache.row(id)) this.#hydrated.add(id);
          const parent = this.#cache.row(id)?.parentID;
          if (parent && !done.has(parent)) remaining.add(parent);
        }
      }
    };
    const registry = new CapabilityRegistry();
    const launch: Launch = (...args) => this.#launch(...args);
    registry.register(
      "prompt",
      (() => {
        const capability = prompt(
          this.client,
          directory,
          (id) => {
            this.#abortCommands(id);
            this.#errors.cancel(id);
          },
          cfg.attachments,
          (sessionID, messageID, origin) => {
            const pending = this.#pendingPrompts.get(sessionID) ??
              new Set<string>();
            pending.add(messageID);
            this.#pendingPrompts.set(sessionID, pending);
            this.#completionChanged(sessionID);
            return this.#retention.observe(
              sessionID,
              `submission:${messageID}`,
              {
                ...(origin ? { origin } : {}),
              },
              Date.now(),
            );
          },
          this.#messages,
          (id, messageID) =>
            !!this.#retention.get(id, `submission:${messageID}`),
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
            const messageID = input.messageID ?? submissionID();
            this.#admitFailureTurn(input.sessionID);
            const token = this.#errors.begin(
              input.sessionID,
              undefined,
              operation?.key.key,
            );
            try {
              const receipt = await capability.prompt(
                { ...input, messageID },
                operation,
              );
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
                  operation?.key.origin,
                  token,
                );
              }
              throw error;
            } finally {
              this.#errors.settled(token);
            }
          },
        };
      })(),
    );
    // V1 shell tools run inside a turn, outside the native PTY registry.
    // V1 can run a shell command, but cannot advertise shell.terminate.
    registry.register("shell", shell(this.client, directory, launch));
    registry.register(
      "commands",
      commands(
        this.client,
        directory,
        launch,
        this.catalogs,
        cfg.attachments,
        (sessionID, error, operation) =>
          this.#requestFailure(
            sessionID,
            "command",
            error,
            undefined,
            operation?.key.origin,
            undefined,
            operation?.key.key,
          ),
      ),
    );
    registry.register("history", this.#history);
    if (digest) registry.register("images", imageReads(digest));
    registry.register("catalogs", {
      watch: (directory, listener, signal, files) => {
        if (files) {
          return Promise.resolve(this.catalogs.retainFiles(directory, signal));
        }
        signal.throwIfAborted();
        const lease = this.catalogs.acquire(directory, true);
        const stop = lease.subscribe(() => listener(lease.snapshot()));
        const release = () => {
          stop();
          lease.release();
        };
        signal.addEventListener("abort", release, { once: true });
        const value = lease.snapshot();
        queueMicrotask(() => {
          if (!signal.aborted) listener(lease.snapshot());
        });
        return Promise.resolve(value);
      },
      demand: (directory, demand, signal) =>
        this.catalogs.demand(directory, demand, signal),
      refresh: async (directory, signal, kinds) => {
        signal?.throwIfAborted();
        const lease = this.catalogs.acquire(directory, false, "read");
        try {
          await lease.refresh(signal, kinds);
          signal?.throwIfAborted();
        } finally {
          lease.release();
        }
      },
    });
    registry.register("files", files(this.client, directory, this.catalogs));
    registry.register("agents", agents(this.client, directory, this.catalogs));
    registry.register("models", models(this.client, directory, this.catalogs));
    registry.register(
      "usage",
      digest
        ? {
          getUsage: async (id, turnID, signal) => {
            const clock = this.publication.replay.clock(id);
            const version = this.publication.replay.version(id);
            const detail = await digest.detail(
              id,
              turnID,
              signal ?? new AbortController().signal,
            );
            return { ...detail, clock, version };
          },
        }
        : {
          getUsage: async (id, turnID, signal) => {
            const clock = this.publication.replay.clock(id);
            const version = this.publication.replay.version(id);
            return {
              ...await usage(this.#db, this.#messages, directory).getUsage(
                id,
                turnID,
                signal,
              ),
              clock,
              version,
            };
          },
        },
    );
    registry.register("source", {
      getSource: async (id, ref, signal) => {
        let value: ReturnType<typeof parseSourceRef>;
        try {
          value = parseSourceRef(ref);
        } catch {
          throw sourceFailure("reference");
        }
        let derived;
        if (value.origin === "record") {
          derived = this.#retention.get(id, value.id)?.message;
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
                  const text = this.publication.source(
                    part.id,
                    id,
                    raw.info.id,
                    part.text ?? "",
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
    });
    if (digest) {
      registry.register("digests", {
        scope: (owner, value) => digest.scope(owner, value),
        release: (owner) => digest.release(owner),
      });
    }
    registry.register(
      "resources",
      resources(this.client, directory, this.catalogs),
    );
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
    registry.register(
      "sessionActions",
      {
        ...nativeActions,
        remove: async (id, operation) => {
          ids.decode(id);
          if (!digest) return await nativeActions.remove(id, operation);
          const handoff = this.#nativeResult(
            operation?.signal,
            operation?.wait,
          );
          let metadata = this.#metadata(id);
          if (!metadata) {
            metadata = mapIndex(
              await handoff.wait(this.client.json<Session>(
                `/session/${encodeURIComponent(ids.decode(id))}`,
                { lane: "interactive", signal: operation?.signal },
              )),
            );
            if (metadata.id !== id) {
              throw new HarnessError(
                "session",
                "Session metadata does not match the requested session.",
              );
            }
            const row = metadata;
            if (
              !handoff.publish(row, () => {
                this.#errors.register(id);
                this.#errorEntry(row);
                this.#sink.session(row);
              })
            ) {
              throw new OperationFailure(
                "unavailable",
                "session.unconfirmed",
                undefined,
              );
            }
          }
          handoff.requireCurrent();
          const intent = crypto.randomUUID(), connection = this.#connection;
          await handoff.wait(
            digest.deleteIntent(id, intent, "begin", connection),
          );
          handoff.requireCurrent();
          try {
            await nativeActions.remove(id, operation);
          } catch (error) {
            if (handoff.current()) {
              await handoff.wait(
                digest.deleteIntent(id, intent, "failed", connection),
              );
            }
            throw error;
          }
          if (!handoff.current()) return;
          await handoff.wait(
            digest.deleteIntent(id, intent, "confirmed", connection),
          );
          if (!handoff.current()) return;
          await handoff.wait(
            digest.deleted(connection, id, ++this.#digestRevision, metadata),
          );
        },
      },
    );
    registry.register(
      "permissions",
      permissions(
        this.client,
        directory,
        (id) => this.#cache.row(id),
        () => this.#permissions.values(),
        () => this.#connection,
      ),
    );
    registry.register(
      "questions",
      questions(
        this.client,
        directory,
        (id) => this.#cache.row(id),
        this.#questions,
        (directory, signal) =>
          this.catalogs.get(directory, "questions", signal),
      ),
    );
    registry.register(
      "revert",
      revert(
        this.client,
        directory,
        (id, signal) => this.core.getSession(id, signal),
        (id) => this.#observeBoundaryIdle(id),
      ),
    );
    registry.register(
      "restore",
      restore(
        this.client,
        directory,
        (id, signal) => this.core.getSession(id, signal),
        (id) => this.#observeBoundaryIdle(id),
      ),
    );
    registry.register(
      "projectEdit",
      projectEditor(
        this.client,
        (project) => {
          this.catalogs.invalidateProject(project.id);
          const update = nativeProjectMetadata({ ...project });
          if (update) this.#sink?.projectMetadata(update, "edit");
        },
        () => this.#connection,
      ),
    );
    this.capabilities = registry.capabilities;
  }
  async #readIdentities(
    digest: DigestPort,
    wanted: readonly string[],
    priority: "user" | "background",
    signal?: AbortSignal,
    purpose?: "destination",
  ) {
    const handoff = this.#nativeResult(signal);
    const destination = purpose === "destination" && wanted.length === 1;
    const rows = await digest.read("identity.batch", {
      ids: [...wanted],
      ...(destination && { destination }),
    }, { owner: `identity:${crypto.randomUUID()}`, priority, signal });
    if (!destination) return rows;
    for (const { id, metadata } of rows) {
      if (id === wanted[0] && metadata?.id === id) {
        handoff.fillMetadata(metadata);
      }
    }
    handoff.requireCurrent();
    return rows.map(function stripMetadataWitness({ metadata: _row, ...id }) {
      return id;
    });
  }
  async #destinationSession(id: string, signal?: AbortSignal) {
    const native = ids.decode(id);
    const handoff = this.#nativeResult(signal);
    const raw = await this.client.json<Session>(
      `/session/${encodeURIComponent(native)}`,
      { lane: "control", signal },
    );
    signal?.throwIfAborted();
    if (raw.id !== native) throw new Error("Native identity mismatch");
    const accepted = handoff.fillMetadata(mapIndex(raw));
    signal?.throwIfAborted();
    handoff.requireCurrent();
    if (!accepted) {
      throw new OperationFailure(
        "unavailable",
        "session.unconfirmed",
        undefined,
      );
    }
    return mapSession(raw);
  }
  #nativeResult(
    signal?: AbortSignal,
    wait: import("@otk/protocol").OperationContext["wait"] = (value) => value,
  ) {
    const sink = this.#sink,
      cache = this.#cache,
      readback = this.cfg.digestReadback,
      generation = this.#connection;
    const controller = this.#controller;
    const current = () =>
      !this.#stopped && this.#sink === sink &&
      this.#connection === generation && !controller?.signal.aborted &&
      !signal?.aborted;
    const present = (id: string) => !!(readback?.hydrated(id) ?? cache.row(id));
    return {
      sink,
      current,
      wait,
      requireCurrent() {
        if (!current()) {
          throw new OperationFailure(
            "unavailable",
            "native.unavailable",
            undefined,
          );
        }
      },
      publish(row: IndexEntry, apply: () => void): boolean {
        if (!current()) return false;
        apply();
        return current() && present(row.id);
      },
      fillMetadata(row: IndexEntry): boolean {
        if (!current()) return false;
        if (present(row.id)) return true;
        sink?.session(row);
        return current() && present(row.id);
      },
    };
  }
  #start(sink: HarnessSink): Promise<void> {
    if (this.#run || this.#stopping) {
      return Promise.reject(
        new HarnessError("started", "Harness is already started"),
      );
    }
    this.#helperObservation = this.cfg.digestReadback?.observeHelper((id) => {
      const summary = this.cfg.digestReadback?.helper(id);
      if (summary) this.#tasks.update(id, summary);
    });
    this.#target = sink;
    this.#stream = this.cfg.report.open({ label: "opencode-v1" }).stream;
    const run = this.#run = {
      controller: new AbortController(),
      task: Promise.resolve(),
    };
    this.#sink = this.#publication(run.controller.signal);
    if (this.digest) {
      this.#deliveryJoin = new DeliveryJoin(
        this.digest,
        (id, fact) => this.#applyDelivered(id, fact),
        (error) =>
          this.diagnostic("warn", "delivery evidence unavailable", error),
        this.digest.publishrows ?? this.cfg.digest.publishrows,
        (id) => {
          const entry = this.#cache.row(id);
          const runID = entry?.activity?.runID;
          return entry?.parentID && runID
            ? { parentID: entry.parentID, runID }
            : undefined;
        },
      );
    }
    const opening = this.digest?.start() ?? Promise.resolve();
    run.task = opening.then(async () => {
      if (!run.controller.signal.aborted) {
        await this.#loop(run.controller.signal);
      }
    });
    this.cfg.report.status({
      state: "connecting",
      capabilities: [
        "permissions.feed",
        "questions.feed",
        "sessions.live.outcomes",
      ] as ReportedCapabilityName[],
    });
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
  #rememberHydrated(ids: Iterable<string>): void {
    for (const id of ids) {
      const row = this.cfg.digestReadback?.hydrated(id);
      if (!row) continue;
      const current = this.#cache.row(id);
      this.#remember(
        current
          ? {
            ...row,
            status: current.status,
            retry: current.retry,
            activity: current.activity,
            activityAuthority: current.activityAuthority,
            attention: current.attention,
          }
          : row,
      );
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
  reportedAgentColor(id: SessionID, agent: string): AgentColor | undefined {
    return this.#colors.peek(this.#directory(id))?.get(agent);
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
    const message = mapMessage(raw.info, raw.parts);
    return transcriptMessageFact(
      message,
      raw.parts,
      raw.info.role === "assistant" && !raw.info.summary
        ? questionStep(raw.info, partClocks(raw.parts))
        : undefined,
    );
  }
  async readReportedSession(
    id: SessionID,
    signal: AbortSignal,
  ): Promise<SessionFact> {
    return sessionReadFact(await this.core.getSession(id, signal));
  }
  async readProjects(signal: AbortSignal): Promise<NativeProjectListResult> {
    const inventory = await this.digest?.projects?.(this.#connection, signal);
    if (!inventory) {
      throw new HarnessError("unavailable", "Native projects unavailable");
    }
    return projectFacts(inventory.projects);
  }
  async refreshReportedQuestions(
    id: SessionID,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.capabilities.questions!.listQuestions(id, signal);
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
    for (const parent of parents) this.#deliveries?.request(parent);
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
      const inputs = [...this.#questions.values()].filter((p) =>
        p.request.sessionID === entry.id &&
        this.#questionFresh.get(p.request.id) === this.#connection
      ).map((p) => p.request.id);
      const permissions = [...this.#permissions.values()].filter((p) =>
        p.request.sessionID === entry.id && p.generation === this.#connection
      ).map((p) => p.request.id);
      // Delivery is the digest store's durable fact. A published entry
      // carries the last fact joined from that store; rows never replace it.
      const published = this.#cache.row(entry.id);
      const delivered = published
        ? published.activity?.delivered
        : entry.activity?.delivered;
      const terminal = this.#terminals.get(entry.id);
      const execution = this.#liveWork.get(entry.id);
      if (
        entry.parentID && terminal?.terminal &&
        (!delivered || delivered.parentID !== entry.parentID ||
          (terminal.runID
            ? terminal.runID !== delivered.runID
            : terminal.terminal !== delivered.terminal))
      ) this.#deliveryJoin?.request([entry.id]);
      return ({
        ...entry,
        activity: {
          ...terminal,
          completion: !signal.aborted && this.#controller &&
              !this.#controller.signal.aborted
            ? this.#completionEvidence(entry.id)
            : undefined,
          ...(terminal?.terminal !== undefined &&
              entry.activity?.terminal === terminal.terminal &&
              entry.activity.terminalOrigin === "historical"
            ? { terminalOrigin: "historical" as const }
            : {}),
          delivered,
          work: {
            keys: execution ? [execution.key] : [],
            fresh: !signal.aborted &&
              execution?.generation === this.#connection,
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
          inputs: {
            keys: inputs,
            fresh: !signal.aborted &&
              (inputs.length > 0 || this.#questions.known(entry.directory)),
          },
          permissions: {
            keys: permissions,
            fresh: !signal.aborted &&
              (permissions.length > 0 ||
                this.#permissionInventories.get(entry.directory) ===
                  this.#connection),
          },
        },
      });
    };
    return connectionPublication(
      {
        invalidate: this.#target.invalidate,
        retainedTerminalSessions: this.#target.retainedTerminalSessions,
        historyStarted: this.#target.historyStarted,
        session: (entry) => this.#reportSessions([evidence(entry)]),
        packet: (entries) =>
          this.#reportSessions(entries.map(evidence), !this.digest),
        content: (id, event) => {
          if (event.op === "part.blocks") {
            throw new Error(
              "Numbered text must originate in transcript publication",
            );
          }
          this.publication.publish(id, event);
        },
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
        const rows = await this.#catalogReads.read("activity.status", {
          directory,
        }, {
          owner: JSON.stringify(["activity", directory, connection]),
          priority: "attention",
          signal: controller.signal,
        });
        if (!this.#current(controller) || connection !== this.#connection) {
          return;
        }
        const running = new Set(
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
          this.publication.sessionEnded(id, "idle");
          this.#recovery.terminal(id);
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
  #resumeRetry(sessionID: string): void {
    const turn = this.#failureTurns.get(sessionID);
    if (!turn?.retryRecord) return;
    const record = this.#retention.get(sessionID, turn.retryRecord);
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
    this.#retention.put({ ...record, message: resumed });
    if (this.publication.subscribed(sessionID)) {
      this.#sink?.content(sessionID, {
        op: "message.upsert",
        message: recordReference(resumed),
      });
    }
  }
  #deliveries?: DeliveryBackfill;
  #deliveryJoin?: DeliveryJoin;
  #applyDelivered(
    id: string,
    fact: import("@otk/protocol").DeliveredEvidence | undefined,
  ): void {
    const entry = this.#cache.row(id);
    if (
      !this.#run || !entry ||
      JSON.stringify(entry.activity?.delivered) === JSON.stringify(fact)
    ) return;
    this.#reportSessions([{
      ...entry,
      activity: {
        ...entry.activity,
        delivered: fact,
        terminalOrigin: "historical",
      },
    }]);
  }
  #terminalCandidates = new Map<string, TerminalEvidence>();
  #idle = new Map<string, number>();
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
  #questionFresh = new Map<string, number>();
  #permissionInventories = new Map<string, number>();
  async #shutdown(): Promise<void> {
    this.#textReports.release();
    await this.#deliveries?.stop();
    this.#deliveries = undefined;
    await this.#deliveryJoin?.stop();
    this.#deliveryJoin = undefined;
    this.#failureTurns.clear();
    this.#failureAttempts.clear();
    this.#helperObservation?.();
    this.#helperObservation = undefined;
    this.#abortCommands();
    this.#errors.reset();
    await this.#tasks.stop();
    await this.#recovery.stop();
    this.#colors.clear();
    await this.catalogs.stop();
    await this.#catalogExecutor?.stop();
    this.#permissions.clear();
    this.#questions.clear();
    this.#questionFresh.clear();
    this.#permissionInventories.clear();
    this.#liveWork.clear();
    this.#pendingPrompts.clear();
    this.#completionReads.clear();
    this.#confirmedIdle.clear();
    this.#terminals.clear();
    this.#terminalCandidates.clear();
    this.#idle.clear();
    this.#selectionIntents.clear();
    this.#reverts.clear();
    this.#revertRecords.clear();
    this.#transcript.release();
    this.#retired.clear();
    this.#closeReport();
    this.#cache.clear();
    // Stop the digest before joining opening: its retired startup gate wakes
    // the adapter's run task, including when a signal arrived during startup.
    const digestStop = this.digest?.stop();
    const completed = await Promise.allSettled([
      this.#run?.task,
      digestStop,
      ...[...this.#commands.values()].map((request) => request.task),
    ]);
    this.#db.close();
    this.#history.close();
    const failed = completed.filter((result): result is PromiseRejectedResult =>
      result.status === "rejected" && !isCancellation(result.reason)
    );
    if (failed.length) {
      throw new AggregateError(
        failed.map((result) => result.reason),
        "Harness lifetime failed",
      );
    }
  }
  #subscriptions(id: string, count: number, resumed = false): void {
    this.publication.subscriptions(id, count);
    if (count && !resumed && !this.#stopped) {
      this.publication.checkpoint(
        id,
        (sessionID, messageID, partID) =>
          this.#recovery.touch(sessionID, messageID, partID),
      );
    }
    if (!count) this.#errors.release(id);
    if (!count) this.#tasks.release(id);
    if (!count) this.#colors.release(id);
    if (!count) this.#reverts.delete(id);
    if (!count) this.#recovery.release(id);
    if (!count) this.#clocks.release(id);
    if (!count) this.#records.release(ids.decode(id));
    if (!count) this.#selectionIntents.release(ids.decode(id));
    if (!count) this.#releaseRevert(id);
    if (!count) this.#transcript.releaseView(id);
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
    priority: import("@otk/harness").ProviderReadOptions["priority"] = "user",
  ): Promise<RevertInfo | undefined> {
    const id = ids.encode(session.id);
    if (!session.revert) {
      this.#reverts.delete(id);
      this.#revertRecords.delete(id);
      return;
    }
    if (this.publication.subscribed(id)) {
      this.#reverts.set(id, session.revert.messageID);
      this.#tasks.cutoff(id, session.revert.messageID);
    }
    const previous = this.#revertRecords.get(id);
    if (previous?.boundaryID === session.revert.messageID) {
      const files = session.revert.diff
        ? parseDiff(session.revert.diff)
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
    priority: import("@otk/harness").ProviderReadOptions["priority"],
  ): Promise<RevertInfo> {
    const id = ids.encode(session.id), boundaryID = session.revert!.messageID;
    let messageIDs = this.#db.revertedMessageIDs(id, boundaryID);
    if (!messageIDs?.includes(boundaryID)) messageIDs = undefined;
    let prompt: import("@otk/protocol").HistoryEntry | undefined;
    try {
      prompt = await this.#history.entry(
        id,
        boundaryID,
        signal,
        priority,
      );
    } catch (error) {
      signal?.throwIfAborted();
      // An unavailable native DB retains the existing API fallback boundary.
      if (messageIDs !== undefined) throw error;
    }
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
      ? parseDiff(session.revert!.diff)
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
  #failureCreated(sessionID: string, recordID?: string): number {
    const previous = recordID && this.#retention.get(sessionID, recordID);
    if (previous) return previous.created;
    // Retained timestamps are the transcript's ordering keys. Allocate once at
    // receipt, including equal/backward clocks; updates keep their original key.
    const latest = this.#retention.page(sessionID, undefined, 1)[0];
    return Math.max(
      Date.now(),
      this.#failureTurns.get(sessionID)?.created ?? 0,
      latest ? latest.time.created + 1 : 0,
    );
  }
  #requestFailure(
    sessionID: string,
    action: string,
    error: unknown,
    recordID?: string,
    origin?: import("@otk/protocol").RequestOrigin,
    request?: ErrorRequest,
    requestID?: string,
  ): void {
    if (!this.#errors.accepts(sessionID)) return;
    if (
      !(error instanceof OperationFailure) ||
      !(error.outcome === "rejected" ||
        error.outcome === "unknown" && error.facts?.status !== undefined)
    ) {
      return;
    }
    // A failure already carrying a retained reference needs no new record.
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
      this.#failureCreated(sessionID, recordID),
      undefined,
      recordID,
    );
    // Keep the original native failure class/certainty and diagnostic identity;
    // annotate its producer-selected facts only after the retained record exists.
    const record = message.parts[0].kind === "external"
      ? message.parts[0].failure?.facts?.record
      : undefined;
    this.#retention.put({
      id: message.id,
      sessionID,
      created: message.time.created,
      message,
    });
    if (error.facts && record) {
      error.facts.record = record;
      error.facts.origin = failure.facts.origin;
    }
    if (this.publication.subscribed(sessionID)) {
      this.#sink.content(sessionID, { op: "message.upsert", message });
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
        : { message: errorMessage(error), kind: normalizeError(error).name }),
      ...(message.parts[0].kind === "external"
        ? { failure: message.parts[0].failure }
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
    options: Parameters<Client["request"]>[1],
  ): ReturnType<Launch> {
    if (this.#stopped) throw new HarnessError("stopped", "Harness is stopped");
    this.#admitFailureTurn(sessionID);
    const controller = new AbortController();
    const token = this.#errors.begin(
      sessionID,
      operation,
      options?.operation?.key.key,
    );
    // V1 session.error has no request key. Only this HTTP continuation owns
    // the launch record; the event path can only borrow observed prompt facts.
    const recordID = `request:failure:launch:${token.id}`;
    const response = this.client.json<void>(path, {
      ...options,
      signal: controller.signal,
      classification: "effect",
    });
    const request = response.catch(
      async (error) => {
        if (!this.#stopped && !controller.signal.aborted) {
          await this.#requestFailure(
            sessionID,
            operation,
            error,
            recordID,
            options?.operation?.key.origin,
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
                kind: normalizeError(error).name,
              },
          );
        }
      },
    ).finally(() => {
      this.#errors.settled(token);
      this.#commands.delete(controller);
    });
    this.#commands.set(controller, { sessionID, task: request });
    // The launch owns HTTP failure retention. Do not hand the rejection to a
    // caller before its record exists, or annotate it after a failed commit.
    const settled = response.catch(async function rejectAfterRetention(error) {
      await request;
      throw error;
    });
    // Unscoped compact callers start the launch without joining it.
    void settled.catch(() => {});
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
  #publishErrors(sessionID: string, errorState: SessionErrorState): void {
    if (this.#stopped) return;
    const error = sessionErrorMessage(errorState);
    if (error) this.publication.sessionEnded(sessionID, "error");
    const entry = this.#cache.row(sessionID);
    if (entry) {
      this.#errorEntry(entry, errorState);
      this.#sink.session(entry);
    }
    if (this.publication.subscribed(sessionID)) {
      this.#sink.content(sessionID, { op: "session.error", error, errorState });
    }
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
  #projectRefresh?: EventRefresh;
  #projectDiscovery = new Map<string, symbol>();
  #disconnect(controller: AbortController): void {
    if (this.#controller === controller && !controller.signal.aborted) {
      this.#textReports.release();
      this.publication.disconnect();
    }
    controller.abort();
  }
  async #loop(signal: AbortSignal): Promise<void> {
    const backoff = new Backoff(this.cfg.harness.reconnectmax);
    while (!signal.aborted) {
      const controller = this.#controller = new AbortController();
      this.#stream ??= this.cfg.report.open({ label: "opencode-v1" }).stream;
      const sink = this.#sink = this.#publication(controller.signal);
      this.#transcript.invalidate();
      controller.signal.addEventListener("abort", () => {
        this.#recovery.release();
        this.#clocks.release();
        this.#selectionIntents.clear();
        this.#releaseRevert();
        this.#tasks.release();
      }, { once: true });
      const watchdog = new Watchdog(
        this.cfg.harness.heartbeattimeout * 1000,
        () => this.#disconnect(controller),
        this.#watchdogTimers,
      );
      let chain = Promise.resolve(), bootstrapping = false, ready = false;
      let review: Promise<void> | undefined;
      let history: Promise<void> | undefined;
      const buffered: Envelope[] = [];
      let bufferedBytes = 0;
      const current = () => this.#current(controller);
      try {
        const health = await this.client.json<{ version: string }>(
          "/global/health",
          { lane: "interactive", signal: controller.signal },
        );
        controller.signal.throwIfAborted();
        this.version = health.version;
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
            if (!current()) return;
            if (event.payload.type === "server.connected") {
              if (bootstrapping) return;
              bootstrapping = true;
              this.#questions.uncertain();
              this.catalogs.reset();
              this.#colors.reset();
              backoff.connected();
              chain = this.#bootstrap(controller).then(
                async (publishHistory) => {
                  if (!this.#current(controller)) return;
                  await this.#snapshotHeldTranscripts(controller);
                  if (!this.#current(controller)) return;
                  while (buffered.length) {
                    if (!this.#current(controller)) return;
                    await this.#handle(buffered.shift()!, controller);
                  }
                  if (!this.#current(controller)) return;
                  bufferedBytes = 0;
                  ready = true;
                  sink.connection("connected");
                  if (!this.#current(controller)) return;
                  history = publishHistory?.().catch((error) => {
                    if (this.#current(controller)) {
                      this.diagnostic("warn", "history", error);
                    }
                  });
                  review = reviewActivity(
                    controller.signal,
                    () => this.#reviewActivity(controller),
                  );
                },
              ).catch((error) => {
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
              chain = chain.then(() => this.#handle(event, controller, true));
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
            if (current() && bootstrapping && !ready) {
              this.#disconnect(controller);
            }
          },
        );
        watchdog.stop();
      } catch (error) {
        if (this.#current(controller)) {
          this.diagnostic("warn", "harness stream", error);
        }
      } finally {
        watchdog.stop();
        this.#disconnect(controller);
        await this.#projectRefresh?.stop();
        this.#projectRefresh = undefined;
        this.#projectDiscovery.clear();
        await chain;
        await history;
        await review;
        buffered.length = 0;
        await this.#tasks.stop();
        this.#recovery.release();
        this.#controller = undefined;
      }
      if (signal.aborted) break;
      for (const entry of this.#cache.entries()) {
        this.#remember({
          ...entry,
          activity: {
            ...entry.activity,
            work: { keys: entry.activity?.work?.keys ?? [], fresh: false },
            inputs: { keys: entry.activity?.inputs?.keys ?? [], fresh: false },
            permissions: {
              keys: entry.activity?.permissions?.keys ?? [],
              fresh: false,
            },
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
    for (const id of new Set(this.#target.retainedSessions ?? [])) {
      if (!this.#current(controller)) return;
      try {
        const page = await this.#messages.page(
          id,
          MESSAGE_PAGE_SIZE,
          undefined,
          this.#directory(id),
          controller.signal,
        );
        if (!this.#current(controller)) return;
        if (!this.#target.retainedSessions?.includes(id)) continue;
        const cutoff = this.#reverts.get(id);
        const facts: MessageFact[] = [];
        const open: Omit<TranscriptAppend, "offset">[] = [];
        for (const row of page.items) {
          const { info, parts } = row;
          if (ids.encode(info.sessionID) !== id) {
            throw new Error("Snapshot session identity mismatch");
          }
          if (cutoff && info.id >= cutoff) continue;
          this.#records.seed(row);
          const assistant = info.role === "assistant" && !info.summary;
          facts.push(transcriptMessageFact(
            mapMessage(info, parts),
            parts,
            assistant ? questionStep(info, partClocks(parts)) : undefined,
          ));
          if (!assistant || assistantSettled(info)) continue;
          for (const part of parts) {
            if (
              (part.type === "text" || part.type === "reasoning") &&
              !part.synthetic &&
              part.time?.start !== undefined && part.time.end === undefined
            ) {
              open.push({
                message: info.id,
                part: part.id,
                text: part.text ?? "",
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
  }

  async #bootstrap(
    controller: AbortController,
  ): Promise<(() => Promise<void>) | undefined> {
    if (!this.#current(controller)) return;
    if (this.#projectRefresh) {
      // Instance disposal can replace the native generation on the same SSE.
      await this.#projectRefresh.stop();
      if (!this.#current(controller)) return;
    }
    this.#projectDiscovery.clear();
    this.#projectRefresh = new EventRefresh(
      controller.signal,
      (error) => {
        if (this.#current(controller)) {
          this.diagnostic("warn", "harness event project refresh", error);
        }
      },
    );
    const sink = this.#sink;
    sink.historyStarted?.();
    this.#hydrated.clear();
    this.#recovery.release();
    this.#records.release();
    this.#reverts.clear();
    this.#selectionIntents.clear();
    this.#tasks.release();
    this.publication.rebind(
      (id, messageID, partID) => this.#recovery.touch(id, messageID, partID),
    );
    // Transport replacement retains last-good event source. Actual instance
    // disposal retires that source at its explicit event boundary instead.
    const since = Date.now() - this.cfg.index.days * 86_400_000;
    const entries = new Map<string, IndexEntry>();
    // Catalog preparation and live publication share one cooperative budget.
    // Bounding only the final writes leaves error/attention reconciliation as
    // an inventory-sized synchronous section on reconnect.
    const budget = this.digest?.publishrows ?? this.cfg.digest.publishrows;
    let quota = budget;
    const each = async <T>(values: Iterable<T>, apply: (value: T) => void) => {
      const rows = values[Symbol.iterator]();
      let done = false;
      try {
        while (!done && this.#current(controller)) {
          await runServingTurn(() => {
            if (!this.#current(controller)) return;
            const until = performance.now() + this.cfg.digest.slicems;
            for (let row = rows.next(); !row.done; row = rows.next()) {
              apply(row.value);
              if (--quota === 0 || performance.now() >= until) {
                quota = budget;
                return;
              }
            }
            done = true;
          });
        }
      } finally {
        if (!done) rows.return?.();
      }
    };
    const connection = ++this.#connection;
    this.#completionReads.clear();
    this.#confirmedIdle.clear();
    this.#pendingPrompts.clear();
    await this.#deliveries?.stop();
    this.#deliveries = undefined;
    const currentSeeds = () =>
      this.#current(controller) && connection === this.#connection;
    const seeds = await this.digest?.projects?.(
      connection,
      controller.signal,
      (values) => {
        if (currentSeeds()) sink.projectSeeds?.(values);
      },
    );
    if (seeds && currentSeeds()) sink.projectSeeds?.(seeds.projects);
    controller.signal.throwIfAborted();
    const retained = this.#target.retainedSessions ?? [];
    // A connected generation must refresh both the pending server queue and
    // open transcripts, which can submit a held draft as soon as it connects.
    const demanded = new Set(retained);
    for (const entry of this.#cache.entries()) {
      if (this.publication.subscribed(entry.id)) demanded.add(entry.id);
    }
    if (seeds && demanded.size) {
      await this.digest?.hydrate?.(
        [...demanded],
        controller.signal,
        true,
      );
      if (!this.#current(controller)) return;
      this.#rememberHydrated(demanded);
      for (const id of demanded) {
        const entry = this.#cache.row(id);
        if (entry) entries.set(id, entry);
      }
    }
    const catalog = seeds
      ? { entries: [], authoritative: true, hints: seeds.hints }
      : await this.digest?.catalog(
        connection,
        controller.signal,
      );
    if (catalog) {
      await each(catalog.entries, (entry) => entries.set(entry.id, entry));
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
    if (!catalog) {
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
    const nextPermissions = new Map<string, PendingPermission>();
    const nextQuestions = new Map<string, PendingQuestion>();
    const knownQuestionDirectories = new Set<string>();
    // Native directory reads create retained instances and touch project clocks.
    // Without native scalar authority only previously observed activity is a
    // candidate. A catalog directory is never itself permission to load an instance.
    const hints = catalog ? catalog.hints : await this.#db.activityCandidates(
      since,
      this.cfg.digest.batch,
      controller.signal,
    );
    const directories = new Set<string>();
    if (hints) await each(hints, (directory) => directories.add(directory));
    else {
      for (const id of this.cfg.digestReadback?.activityRecovery() ?? []) {
        const directory = (entries.get(id) ?? this.#cache.row(id))?.directory;
        if (directory) directories.add(directory);
      }
      await each(this.#cache.entries(), (entry) => {
        if (
          entry.status !== "idle" || entry.attention.error ||
          pendingOwners.has(entry.id)
        ) {
          directories.add(entry.directory);
        }
      });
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
    const routing = new Set<string>();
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
          return await this.#catalogReads.read(kind, { directory }, options);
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
        const running = new Set(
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
        await each(permissions, ({ tool, ...request }) => {
          void this.#errors.retainHistory(
            request.sessionID,
            `permission.observe:${request.id}`,
            () =>
              this.#retention.observe(
                request.sessionID,
                `permission:${request.id}`,
                { ...request },
                request.time,
              ),
          ).catch((error) =>
            this.diagnostic("warn", "pending permission history", error)
          );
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
              tool,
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
          if (pending.directory === directory) nextPermissions.set(id, pending);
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
          });
        });
        knownQuestionDirectories.add(directory);
      } else {
        await each(this.#questions.values(), (pending) => {
          if (pending.directory === directory) {
            nextQuestions.set(pending.request.id, pending);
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
    if (seeds) {
      // Activity inventories identify real blocked/running work independently
      // of view demand. Acquire its routing ancestry before deriving family
      // counts; placeholder entries cannot establish family membership.
      const active = [...routing];
      await this.core.hydrate!(active, controller.signal);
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
    for (const id of this.#questionFresh.keys()) {
      if (!nextQuestions.has(id)) this.#questionFresh.delete(id);
    }
    for (const pending of nextQuestions.values()) {
      if (
        pending.directory && knownQuestionDirectories.has(pending.directory)
      ) {
        this.#questionFresh.set(pending.request.id, this.#connection);
      }
    }
    if (!this.#current(controller)) return;
    if (this.digest) {
      // The scoped sink reconciles catalog packets without replacing absent
      // rows. Admit terminal facts together before observing individual rows.
      await applyStartupChunks(
        entries.values(),
        {
          maxRows: Math.min(8, budget),
          budgetMs: this.cfg.digest.slicems,
          cpu: this.cfg.digest.cpu,
        },
        controller.signal,
        (packet) => {
          if (this.#current(controller) && packet.length) {
            sink.packet([...packet]);
          }
        },
      );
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
    await each(this.#permissions.values(), ({ request, generation }) => {
      group(request.sessionID).permission.push(
        permissionFact(request, generation === connection),
      );
    });
    await each(this.#questions.values(), ({ request }) => {
      group(request.sessionID).question.push(
        questionFact(
          request,
          this.#questionFresh.get(request.id) === connection,
        ),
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
    if (this.digest) {
      this.#deliveries = new DeliveryBackfill(
        this.digest,
        (parent, updates, reset) => {
          if (
            !this.#current(controller) || connection !== this.#connection
          ) return;
          const dirty = new Set(updates.map((row) => row.id));
          if (reset) {
            for (const entry of this.#cache.entries()) {
              if (entry.parentID === parent) dirty.add(entry.id);
            }
          }
          this.#deliveryJoin?.request(dirty);
        },
        (error) =>
          this.diagnostic("warn", "delivery evidence unavailable", error),
      );
    }
    sink.projectAuthority?.(hints ? "current" : "unknown");
    return () =>
      this.#publishHistory(controller, sink, connection, budget, demanded);
  }

  #requestRetainedDeliveries(
    sink: Publication,
    candidates: readonly string[],
  ): void {
    for (
      const id of sink.retainedTerminalSessions?.(candidates) ?? candidates
    ) {
      const parent =
        (this.#cache.row(id) ?? this.cfg.digestReadback?.hydrated(id))
          ?.parentID;
      if (parent) this.#deliveries?.request(parent);
    }
  }

  async #publishHistory(
    controller: AbortController,
    sink: Publication,
    connection: number,
    maxRows: number,
    demanded: ReadonlySet<string>,
  ): Promise<void> {
    const current = () =>
      this.#current(controller) && this.#connection === connection;
    const signal = controller.signal;
    const budget = {
      maxRows,
      budgetMs: this.cfg.digest.slicems,
      cpu: this.cfg.digest.cpu,
    };
    // A retained helper with an independent early demand may already have
    // routing metadata even when the native terminal inventory omits it.
    if (this.#deliveries) {
      await applyStartupChunks(demanded, budget, signal, (ids) => {
        if (current()) this.#requestRetainedDeliveries(sink, ids);
      });
    }
    const digest = this.digest;
    const order = new StartupTerminalOrder({
      current,
      signal,
      batch: maxRows,
      snapshot: (id) =>
        this.#cache.row(id) ?? this.cfg.digestReadback?.hydrated(id),
      read: digest &&
        ((ids) =>
          digest.read("supervision.terminalsByID", { ids }, {
            owner: `supervision:${connection}`,
            priority: "background",
            signal,
          })),
    });
    let after = "";
    while (current()) {
      const rows = digest
        ? await digest.read("supervision.terminals", { after }, {
          owner: `supervision:${connection}`,
          priority: "background",
          signal,
        })
        : await runServingTurn(
          () => current() ? this.#db.terminals(after, maxRows) : [],
          signal,
        );
      if (!current()) return;
      if (!rows.length) break;
      const ordered = await order.page(rows);
      if (!current()) return;
      await applyStartupChunks(ordered, budget, signal, (page) => {
        if (!current()) return;
        const packet: IndexEntry[] = [];
        for (const row of page) {
          const live = this.#cache.row(row.id) ??
            this.cfg.digestReadback?.hydrated(row.id);
          if (this.#retired.has(row.id) || !this.#errors.accepts(row.id)) {
            continue;
          }
          // Only the worker's source is already proven. Standalone lookup
          // still requires identity agreement with the live API catalog.
          if (
            !this.digest && (!live || live.directory !== row.directory ||
              live.timeCreated !== row.timeCreated)
          ) continue;
          this.#terminals.set(
            row.id,
            latestTerminal(this.#terminals.get(row.id), row.activity),
          );
          packet.push(live ?? row);
          if (row.parentID) this.#deliveries?.request(row.parentID);
        }
        if (packet.length) sink.packet(packet);
      });
      after = rows.at(-1)!.id;
    }
    if (current()) sink.bootstrapComplete();
  }
  #hasProvenPendingRoute(id: string, directory?: string): boolean {
    let reachedRoot = false;
    sessionAncestors(id, (key) => {
      const entry = this.#cache.row(key) ??
        this.cfg.digestReadback?.hydrated(key);
      if (
        !entry?.directory || !entry.projectID ||
        this.#retired.has(key) ||
        key === id && directory !== undefined && entry.directory !== directory
      ) return;
      // A stopped walk is not proof unless it actually saw a native root.
      reachedRoot = entry.parentID === undefined;
      return entry;
    });
    return reachedRoot;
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
    request?: import("@otk/protocol").QuestionRequest,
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
    this.publication.sessionEnded(id, "deleted");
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
      {
        sink.content(id, {
          op: "permission.remove",
          requestID: key,
          sessionID: id,
        });
      }
    }
    for (const { request } of this.#questions.values()) {
      if (request.sessionID !== id) continue;
      const key = request.id;
      this.#question(key);
      {
        sink.content(id, {
          op: "question.remove",
          requestID: key,
          sessionID: id,
        });
      }
    }
    if (!this.digest) {
      this.#retired.add(id);
      this.#cache.remove(id);
      sink.remove(id);
    }
    this.#tasks.dispose(id);
    this.#colors.release(id);
    this.#reverts.delete(id);
    this.#revertRecords.delete(id);
    this.#recovery.release(id);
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
  /** End native ownership while retaining the authoritative metadata identity. */
  retireSession(id: string): void {
    this.#retired.add(id);
    void this.#disposeSession(id);
    const entry = this.#cache.row(id);
    if (entry) {
      entry.status = "idle";
      delete entry.retry;
      entry.attention = {
        permissions: 0,
        questions: 0,
        childPermissions: 0,
        childQuestions: 0,
      };
      this.#sink.session(entry);
    }
  }
  restoreSession(id: string): void {
    this.#retired.delete(id);
  }
  async #handle(
    event: Envelope,
    controller: AbortController,
    live = false,
  ): Promise<void> {
    try {
      await this.#event(event, controller, live);
    } catch (error) {
      if (this.#current(controller)) {
        this.diagnostic("warn", `harness event ${event.payload?.type}`, error);
      }
    }
  }
  #queueProjects(
    controller: AbortController,
    directory?: string,
    discover = false,
  ): void {
    const refresh = this.#projectRefresh, digest = this.digest;
    if (!refresh || !digest?.projects) return;
    const discovery = this.#projectDiscovery;
    let attempt: { directory: string; token: symbol } | undefined;
    if (directory === undefined) discovery.clear();
    else if (!discover) discovery.delete(directory);
    else {
      if (discovery.has(directory)) return;
      attempt = { directory, token: Symbol() };
      discovery.set(directory, attempt.token);
    }
    const connection = this.#connection, sink = this.#sink;
    // Live seed reads share one owner so a held older read cannot publish
    // after a newer create/delete refresh or an inventory fallback.
    refresh.request(
      directory === undefined ? "inventory" : `project:${directory}`,
      async (latest) => {
        const current = () =>
          latest() && this.#current(controller) &&
          connection === this.#connection &&
          (!attempt || discovery.get(attempt.directory) === attempt.token);
        let settled = false;
        try {
          if (!current()) return;
          const seeds = await digest.projects!(
            connection,
            refresh.signal,
            undefined,
            directory,
          );
          if (!current()) return;
          sink.projectSeeds?.(seeds.projects, directory);
          settled = current();
        } finally {
          if (
            !settled && attempt &&
            discovery.get(attempt.directory) === attempt.token
          ) {
            discovery.delete(attempt.directory);
          }
        }
      },
    );
  }
  async #event(
    event: Envelope,
    controller: AbortController,
    live: boolean,
  ): Promise<void> {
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
      if (catalogKinds.includes("agents")) this.#colors.reset();
      if (catalogKinds.includes("project") && this.digest?.projects) {
        if (type === "project.updated" && p) {
          const update = nativeProjectMetadata(p);
          if (update) {
            sink.projectMetadata(update, "event");
            return;
          }
        }
        this.#queueProjects(controller);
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
    if (typeof nativeID === "string" && type.startsWith("message.")) {
      const id = ids.encode(nativeID);
      this.#transcript.changed(id);
      const messageID = type === "message.updated"
        ? (p.info as Info | undefined)?.id
        : (p.part as RawPart | undefined)?.messageID ?? p.messageID;
      if (typeof messageID === "string") {
        this.publication.replay.observeWitness(id, messageID);
      }
    }
    if (this.digest && typeof nativeID === "string") {
      const id = ids.encode(nativeID), revision = ++this.#digestRevision;
      if (type === "session.deleted") {
        this.#retired.add(id);
        this.#selectionIntents.release(nativeID);
        this.#clocks.release(id);
        this.#releaseRevert(id);
        const metadata = this.#metadata(id) ?? mapIndex(p.info as Session);
        void this.digest.deleted(
          this.#connection,
          id,
          revision,
          metadata,
        ).catch((error) => this.diagnostic("warn", "digest deletion", error));
      } else if (
        [
          "session.created",
          "session.updated",
          "message.updated",
          "message.removed",
          "message.part.updated",
          "message.part.removed",
          "session.status",
          "session.idle",
          "session.error",
          "permission.asked",
          "question.asked",
        ].includes(type)
      ) {
        this.digest.observe(this.#connection, [{
          sessionID: id,
          ...(event.directory
            ? {
              metadata: {
                ...(type === "session.created" || type === "session.updated"
                  ? mapIndex(p.info as Session)
                  : this.#activityEntry(id, event.directory)),
                status: "idle" as const,
                retry: undefined,
                attention: {
                  permissions: 0,
                  questions: 0,
                  childPermissions: 0,
                  childQuestions: 0,
                },
              },
            }
            : {}),
          revision,
          reason: type === "session.created" || type === "session.updated"
            ? "metadata"
            : type.startsWith("message.")
            ? "messages"
            : "attention",
          ...(type === "message.updated"
            ? { messages: [(p.info as Info).id] }
            : type === "message.removed"
            ? { messages: [String(p.messageID)] }
            : type.startsWith("message.part.")
            ? {
              messages: [String((p.part as RawPart)?.messageID ?? p.messageID)],
            }
            : {}),
        }]);
      }
      if (
        [
          "message.updated",
          "message.removed",
          "message.part.updated",
          "message.part.removed",
        ].includes(type) &&
        (this.#cache.row(id)?.parentID || this.cfg.digestReadback?.helper(id))
      ) {
        this.digest.observe(this.#connection, [{
          sessionID: id,
          revision,
          reason: "helper",
          messages: [
            String(
              p.messageID ?? (p.info as Info)?.id ??
                (p.part as RawPart)?.messageID ?? "",
            ),
          ],
        }]);
      }
    }
    if (type === "server.instance.disposed") {
      this.#textReports.release();
      this.publication.ownerLost();
      this.publication.release();
      this.#transcript.invalidate();
      this.#abortCommands();
      this.#errors.reset();
      this.#questions.uncertain();
      this.catalogs.reset(event.directory);
      this.#colors.reset();
      try {
        const publishHistory = await this.#bootstrap(controller);
        await publishHistory?.();
      } catch (error) {
        // A failed authoritative bootstrap remains a connection-level failure.
        this.#disconnect(controller);
        throw error;
      }
      return;
    }
    const info = p.info as Info | undefined;
    const raw = p.part as RawPart | undefined;
    const sessionID = typeof nativeID === "string" ? ids.encode(nativeID) : "";
    if (
      sessionID && type === "message.part.updated" && raw &&
      (raw.tool === "task" && raw.state?.status === "completed" ||
        raw.type === "text" && raw.synthetic)
    ) this.#deliveries?.record(sessionID, { id: raw.id });
    if (
      sessionID &&
      (type === "message.part.removed" || type === "message.removed")
    ) {
      this.#deliveries?.request(sessionID, true);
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
      if (type === "session.deleted") {
        this.#failureTurns.delete(sessionID);
        this.#failureAttempts.remove(sessionID);
      }
    }
    if (
      sessionID && this.digest?.projects &&
      (type === "permission.asked" || type === "question.asked") &&
      !this.#hasProvenPendingRoute(sessionID, event.directory)
    ) {
      // Unknown routes still use keyed hydration, even without view demand.
      // Proven routes need no read before publishing mandatory pending input.
      try {
        await this.core.hydrate!([sessionID], controller.signal);
      } catch (error) {
        if (!this.#current(controller)) return;
        // Unavailable routing cannot discard an authoritative received request.
        // Retain its direct attention/actions while native metadata recovers.
        this.diagnostic("warn", "pending input routing", error);
      }
      if (!this.#current(controller)) return;
    }
    let entry = this.#cache.row(sessionID) ??
      this.cfg.digestReadback?.hydrated(sessionID);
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
    if (
      this.#retired.has(sessionID) &&
      type !== "session.created" && type !== "session.updated" &&
      type !== "session.deleted"
    ) return;
    if (type === "session.created" || type === "session.updated") {
      this.#catalogExecutor?.invalidateSessionLists();
      if (typeof info?.id !== "string" || !info.id) {
        throw new Error(`Malformed ${type}: session id missing`);
      }
      const session = p.info as Session,
        mapped = mapIndex(session),
        old = this.#cache.row(mapped.id);
      if (!this.digest) this.#retired.delete(mapped.id);
      const previousCutoff = this.#reverts.get(mapped.id);
      if (session.revert && previousCutoff !== session.revert.messageID) {
        sink.heldRepair?.(mapped.id, {
          kind: "revert",
          boundaryID: session.revert.messageID,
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
      if (
        this.publication.subscribed(mapped.id) &&
        (session.revert || previousCutoff) &&
        previousCutoff !== session.revert?.messageID
      ) {
        // Cutoff authority is synchronous; only its optional presentation waits.
        this.#releaseRevert(mapped.id);
        if (session.revert) {
          this.#reverts.set(mapped.id, session.revert.messageID);
          this.#tasks.cutoff(mapped.id, session.revert.messageID);
        } else {
          this.#reverts.delete(mapped.id);
          this.#revertRecords.delete(mapped.id);
        }
        const local = new AbortController();
        this.#revertReads.set(mapped.id, local);
        const signal = AbortSignal.any([controller.signal, local.signal]);
        const epoch = this.publication.replay.clock(mapped.id).epoch;
        void this.#revertInfo(session, signal, "visible").then((revert) => {
          if (
            signal.aborted || !this.#current(controller) ||
            !this.publication.subscribed(mapped.id) ||
            this.publication.replay.clock(mapped.id).epoch !== epoch ||
            this.#revertReads.get(mapped.id) !== local
          ) return;
          sink.content(mapped.id, {
            op: "session.revert",
            boundaryID: revert?.boundaryID,
            messageIDs: revert?.messageIDs ?? [],
            files: revert?.files || [],
            prompt: revert?.prompt,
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
      if (type === "session.created") {
        this.#queueProjects(
          controller,
          mapped.directory,
          live,
        );
      }
      return;
    }
    if (type === "session.deleted") {
      const id = (p.info as Session).id;
      if (typeof id !== "string" || !id) {
        throw new Error("Malformed session.deleted: session id missing");
      }
      await this.#disposeSession(ids.encode(id));
      await this.#retention.remove(ids.encode(id));
      this.#queueProjects(controller, (p.info as Session).directory);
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
        const previous = this.#retention.get(sessionID, key);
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
        await this.#retention.put({ id: key, sessionID, created, message });
        const turn = this.#failureTurns.get(sessionID);
        if (turn && message.runStatus?.state === "retrying") {
          turn.retryRecord = key;
        }
        if (this.publication.subscribed(sessionID)) {
          sink.content(sessionID, {
            op: "message.upsert",
            message: recordReference(message),
          });
        }
      } else if (status.type === "busy") {
        await this.#resumeRetry(sessionID);
      }
      if (status.type === "idle") {
        for (const observation of this.#boundaryIdle.get(sessionID) ?? []) {
          if (observation.signal === controller.signal) observation.observe();
        }
        this.publication.sessionEnded(sessionID, "idle");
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
        this.#recovery.terminal(sessionID);
        this.#confirmCompletion(sessionID);
      }
      return;
    }
    if (type === "session.error") {
      if (!this.#errors.accepts(sessionID)) return;
      if (this.#failureAttempts.replay(sessionID, event.payload.id)) return;
      const error = p.error as Info["error"];
      this.publication.sessionEnded(
        sessionID,
        error?.name === "MessageAbortedError" ? "aborted" : "error",
      );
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
      const origin = this.#retention.get(
        sessionID,
        `submission:${this.#failureTurns.get(sessionID)?.prompt}`,
      )?.request?.origin as
        | import("@otk/protocol").RequestOrigin
        | undefined;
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
          ...(origin ? { origin } : {}),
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
        this.#failureCreated(sessionID, recordID),
        this.#failureTurns.get(sessionID)?.prompt,
        recordID,
        terminal,
      );
      const previous = this.#retention.get(sessionID, message.id);
      const priorPart = previous?.message?.parts.find((part) =>
        part.kind === "external" && part.failure
      );
      const priorFailure = priorPart?.kind === "external"
        ? priorPart.failure
        : undefined;
      const priorReason = priorFailure?.facts?.reason,
        nextReason = failure.facts.reason;
      // Stock getModel and promptAsync report the same failed turn twice. The
      // native cause stays diagnostic; identical readable facts enrich one row.
      const reason = priorReason && nextReason?.includes(priorReason)
        ? priorReason
        : [...new Set([priorReason, nextReason].filter(Boolean))].join("\n");
      const mergedOrigin = priorFailure?.facts?.origin ?? failure.facts.origin;
      const retained = requestFailureRecord(
        sessionID,
        {
          ...failure,
          diagnosticID: priorFailure?.diagnosticID ?? failure.diagnosticID,
          facts: {
            ...priorFailure?.facts,
            ...failure.facts,
            ...(mergedOrigin ? { origin: mergedOrigin } : {}),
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
        ? retainedPart.failure
        : undefined;
      await this.#retention.put({
        id: message.id,
        sessionID,
        created: previous?.created ?? message.time.created,
        message: retained,
      });
      if (this.publication.subscribed(sessionID)) {
        sink.content(sessionID, {
          op: "message.upsert",
          message: retained,
        });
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
      const time = this.#permissions.get(request.id)?.request.time ??
        Date.now();
      const mapped = mapPermission(request, time);
      const previous = this.#permissions.get(request.id)?.request.sessionID;
      this.#permissions.set(request.id, {
        request: mapped,
        directory: event.directory,
        tool: request.tool,
        generation: this.#connection,
      });
      if (previous !== sessionID) {
        if (previous) {
          sink.content(previous, {
            op: "permission.remove",
            requestID: request.id,
            sessionID: previous,
          });
        }
      }
      sink.content(sessionID, {
        op: "permission.upsert",
        request: mapped,
      });
      await this.#errors.retainHistory(
        sessionID,
        `permission.ask:${request.id}`,
        () =>
          this.#retention.observe(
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
      const previous = this.#permissions.get(String(p.requestID));
      this.#permissions.delete(String(p.requestID));
      const owner = previous?.request.sessionID ?? sessionID;
      sink.content(owner, {
        op: "permission.remove",
        requestID: String(p.requestID),
        sessionID: owner,
      });
      const key = `permission:${String(p.requestID)}`;
      await this.#errors.retainHistory(sessionID, key, async () => {
        const retained = this.#retention.get(sessionID, key);
        const created = retained?.created ?? Date.now();
        const message = eventRecord(
          ids.decode(sessionID),
          key,
          created,
          type,
          p,
          retained?.request,
        );
        await this.#retention.put({
          id: key,
          sessionID,
          created,
          request: retained?.request,
          message,
        });
        if (this.publication.subscribed(sessionID)) {
          sink.content(sessionID, {
            op: "message.upsert",
            message: recordReference(message),
          });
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
          this.#retention.observe(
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
        const retained = this.#retention.get(sessionID, key);
        const created = retained?.created ?? Date.now();
        const message = eventRecord(
          ids.decode(sessionID),
          key,
          created,
          type,
          p,
          retained?.request,
        );
        await this.#retention.put({
          id: key,
          sessionID,
          created,
          request: retained?.request,
          message,
        });
        if (this.publication.subscribed(sessionID)) {
          sink.content(sessionID, {
            op: "message.upsert",
            message: recordReference(message),
          });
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
      sink.activity(sessionID, {
        state: "busy",
        reply: info.id,
        at: info.time.created,
      });
    }
    const completedOutput =
      type === "message.updated" && info?.role === "assistant" &&
        assistantSettled(info)
        ? this.publication.outputEnd(info.id)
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
    }
    if (
      type === "message.updated" && info?.role === "assistant" &&
      assistantSettled(info)
    ) {
      this.#recovery.checkpoint(
        sessionID,
        info.id,
        String(++this.#recoveryRevision),
      );
      this.#recovery.terminal(sessionID, info.id);
    } else if (type === "message.updated" && info) {
      this.#recovery.checkpoint(
        sessionID,
        info.id,
        String(++this.#recoveryRevision),
      );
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
      if (parent) this.#deliveries?.request(parent, true);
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
      this.#records.remove(ids.decode(sessionID), String(p.messageID));
      this.#clocks.release(sessionID, String(p.messageID));
      this.#selectionIntents.release(ids.decode(sessionID));
      this.#recovery.message(String(p.messageID), sessionID);
      this.publication.replyRemoved(sessionID, String(p.messageID));
    }
    if (type === "message.part.removed") {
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
      this.#recovery.part(String(p.messageID), String(p.partID), sessionID);
      this.publication.partRemoved(
        sessionID,
        String(p.messageID),
        String(p.partID),
      );
    }
    if (type === "message.part.updated" && raw && raw.tool !== "task") {
      this.#tasks.remove(sessionID, raw.messageID, raw.id);
    }
    const record = type === "message.part.updated" && raw &&
        this.publication.subscribed(sessionID)
      ? this.#records.part(raw)
      : undefined;
    let reportedText = false;
    if (type === "message.part.updated" && raw) {
      this.#clocks.release(sessionID, raw.messageID);
      this.#recovery.part(raw.messageID, raw.id, sessionID);
      if (
        raw.type === "tool" ||
        ((raw.type === "text" || raw.type === "reasoning") &&
          raw.time?.start !== undefined)
      ) {
        this.publication.observeOutput(
          sessionID,
          raw.messageID,
          Date.now(),
          raw.type === "tool" ? raw.state?.time?.end : raw.time?.end,
          raw.id,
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
    if (type === "message.removed") {
      this.#tasks.remove(sessionID, String(p.messageID));
    }
    if (type === "message.part.removed") {
      this.#tasks.remove(sessionID, String(p.messageID), String(p.partID));
    }
    if (!this.publication.subscribed(sessionID)) {
      if (type === "message.removed") {
        sink.heldContent?.(sessionID, {
          op: "message.remove",
          messageID: String(p.messageID),
        });
      } else if (type === "message.part.removed") {
        sink.heldContent?.(sessionID, {
          op: "part.remove",
          messageID: String(p.messageID),
          partID: String(p.partID),
        });
      } else if (type === "message.part.updated" && raw && !reportedText) {
        sink.content(sessionID, {
          op: "part.upsert",
          messageID: raw.messageID,
          part: mapPart(raw),
        }, [raw]);
      }
      return;
    }
    const content = (op: ContentOp, native?: readonly RawPart[]) => {
      if (this.#current(controller) && this.publication.subscribed(sessionID)) {
        sink.content(sessionID, op, native);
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
              completedOutput ?? this.publication.outputTime(info!.id),
              undefined,
              native.parts,
            ),
            colors = this.#colors.peek(this.#directory(sessionID), sessionID);
          if (!this.#current(controller)) return;
          if (message.role !== "context" && message.agent !== undefined) {
            message.agentColor = colors?.get(message.agent);
          }
          const boundaries = message.role === "assistant" ? message.parts : [];
          content({
            op: "message.upsert",
            message: message.role === "assistant"
              ? { ...message, parts: [] }
              : message,
          }, native.parts);
          if (
            message.role === "assistant" &&
            this.#transcript.questionEdge(sessionID, message.replyTo)
          ) {
            content({ op: "stream.reconcile" });
          }
          for (const part of boundaries) {
            content({ op: "part.upsert", messageID: message.id, part });
          }
          if (
            message.role === "assistant" &&
            isAssistantTerminal(message) &&
            completedOutput === undefined &&
            !this.#recovery.scoped(sessionID) &&
            !this.#recovery.snapshot(sessionID).some((p) =>
              p.messageID === message.id
            )
          ) {
            const epoch = this.publication.replay.clock(sessionID).epoch;
            const messageID = message.id;
            this.#clocks.request(
              sessionID,
              messageID,
              controller.signal,
              (lastOutput) => {
                if (
                  this.#current(controller) &&
                  this.publication.subscribed(sessionID) &&
                  this.publication.replay.clock(sessionID).epoch === epoch
                ) {
                  content({
                    op: "message.clock",
                    messageID,
                    lastOutput,
                  });
                }
              },
            );
          }
        }
        break;
      case "message.removed":
        content({ op: "message.remove", messageID: String(p.messageID) });
        break;
      case "message.part.updated": {
        if (!raw) break;
        // Every live part reaches the selection owner, including the synthetic
        // approval part inside plan_exit's agent-bearing user record.
        const intent = this.#selectionIntents.part(raw);
        if (record && (record.info.role === "user" || record.info.summary)) {
          content({
            op: "message.upsert",
            message: mapMessage(record.info, record.parts),
          }, record.parts);
          break;
        }
        if (reportedText) break;
        const part = mapPart(raw);
        if (part.kind === "tool" && intent) part.call.selectionIntent = intent;
        if (part.kind === "tool" && raw.tool === "task") {
          part.call = this.#tasks.shape(raw);
          referencePart(part, raw.messageID);
          if (!this.#current(controller)) return;
        }
        const lastOutput = this.publication.outputTime(raw.messageID);
        content({
          op: "part.upsert",
          messageID: raw.messageID,
          part,
          ...(lastOutput === undefined ? {} : { lastOutput }),
        }, [raw]);
        if (
          raw.tool === "question" && raw.state?.status !== "pending" &&
          this.#transcript.questionEdge(
            sessionID,
            record?.info.parentID ?? undefined,
            true,
          )
        ) {
          content({ op: "stream.reconcile" });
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
            content({
              op: "message.upsert",
              message: mapMessage(record.info, record.parts),
            }, record.parts);
          } else {content({
              op: "part.upsert",
              messageID: raw.messageID,
              part: mapPart(raw),
            }, [raw]);}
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
          this.#recovery.touch(sessionID, String(p.messageID), id);
        }
        break;
      }
      case "message.part.removed":
        content({
          op: "part.remove",
          messageID: String(p.messageID),
          partID: String(p.partID),
        });
        {
          const record = this.#records.get(
            ids.decode(sessionID),
            String(p.messageID),
          );
          if (record && (record.info.role === "user" || record.info.summary)) {
            content({
              op: "message.upsert",
              message: mapMessage(record.info, record.parts),
            }, record.parts);
          }
        }
        break;
      case "todo.updated":
        content({
          op: "todo.set",
          items: (p.todos as Todo[]).map((todo) => ({
            content: todo.content,
            status: todo.status,
            priority: todo.priority,
          })),
        });
        break;
      case "session.diff":
        content({ op: "diff.set", files: mapDiffs(p.diff as RawDiff[]) });
        break;
      default:
        this.#ignored(type);
    }
  }
}
