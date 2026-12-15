// SPDX-License-Identifier: LGPL-3.0-only
import { isOpencodeV2Version } from "./native-compatibility.ts";
import { projectEditor } from "./project-edit.ts";
import { V2Providers } from "./providers.ts";
import type { ClaudeExternalRuntime } from "./claude-external.ts";
import {
  affectedProjectDirectories,
  nativeProjectMetadata,
  observedProjectFacts,
  reportedProject,
  reportedProjects,
  V2ProjectInventory,
} from "./project-presentation.ts";
import type {
  NativeProjectListResult,
  ReportPort,
  SessionFact,
  SessionID,
  StreamID,
} from "@otk/contract";
import {
  createSerializedReview,
  DeliveryBackfill,
  DeliveryJoin,
  reviewActivity,
} from "@otk/harness";
import {
  type DigestPolicy,
  type DigestPort,
  EventRefresh,
  type ExternalToolRegistration,
  ExternalToolSignIns,
  type Harness,
  type HarnessCore,
  HarnessError,
  type HarnessSink,
  imageReads,
  type ProviderReadPort,
  SessionErrors,
  SessionIndex,
  StartupTerminalOrder,
} from "@otk/harness";
import type {
  Capabilities,
  ContentSession,
  OperationContext,
  SessionMetadata,
} from "@otk/protocol";
import {
  type ErrorObservation,
  historicalTerminalDelta,
  latestTerminal,
  OperationFailure,
  type PublicFailure,
  sessionErrorMessage,
  StoppedError,
  type TerminalEvidence,
} from "@otk/protocol";
import { type DiscoveredService, discoverV2 } from "./discovery.ts";
import { opencodeV2SessionID as ids } from "./ids.ts";
import { type V2Event, V2Stream } from "./stream.ts";
import {
  type OpenCodeClient,
  type V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "./client.ts";
import {
  deliveryCoversTerminal,
  metadata,
  millis,
  type NativeSession,
  reportedSession,
  reportedSessionRead,
  session,
  type SessionFacts,
} from "./metadata.ts";
import { V2SessionLists } from "./session-lists.ts";
import { applyStartupChunks, runBoundedConcurrency } from "./startup-chunks.ts";
import { V2Catalogs } from "./catalogs.ts";
import { mapAgents } from "./catalog-readers.ts";
import { Transcript } from "./transcript.ts";
import { errorText } from "./classify.ts";
import { revertSession, sessionActions } from "./session-actions.ts";
import { readSessionActivity } from "./recency.ts";
import { commands } from "./commands.ts";
import { pendingReport, type PendingRoute, V2Pending } from "./pending.ts";
import { V2Prompt, v2PromptDelivery } from "./prompt.ts";
import { parkedShellResult, V2Shells } from "./shells.ts";
import { requestFailureRecord } from "./request-failure.ts";
import { V2SessionCache } from "./session-cache.ts";

export interface OpencodeV2ServerConfig {
  serviceFile: string;
  harness: {
    requestms: number;
    reconnectmax: number;
    heartbeattimeout: number;
  };
  messages: import("@otk/protocol").MessagePolicy;
  digest?: DigestPolicy;
  catalogs?: { pending: number; concurrency: number };
  attachments?: import("@otk/protocol").AttachmentPolicy;
  claude?: ClaudeExternalRuntime;
  externalTools?: readonly ExternalToolRegistration[];
  activityReviewMs?: number;
  report: ReportPort;
}
type MetadataRefresh = {
  event: V2Event;
  execution?: V2Event;
  executionStarted?: boolean;
  failure?: PublicFailure;
  retry?: V2Event;
  shellEnd?: number;
  projects?: boolean;
};
/** Managed-service connection, native identity and capability composition. */
export class OpencodeV2ServerAdapter implements Harness {
  storage(storage: import("@otk/harness").PluginStorage): void {
    this.transcript.requests.bind(storage);
    this.transcript.helperEdges.bind(storage);
  }
  catalogSnapshots: NonNullable<Harness["catalogSnapshots"]> = (snapshots) => {
    this.catalogs?.catalogs.bindSnapshots(snapshots);
  };
  readonly core: HarnessCore;
  readonly capabilities: Readonly<Capabilities>;
  readonly digest?: DigestPort;
  readonly catalogs?: V2Catalogs;
  readonly stream: V2Stream;
  readonly providers: V2Providers;
  readonly transcript: Transcript;
  readonly pending: V2Pending;
  readonly prompts: V2Prompt;
  readonly #shells = new V2Shells();
  #sink?: HarnessSink;
  #reportStream?: StreamID;
  readonly #projectInventory = new V2ProjectInventory();
  #sessionBatch?: SessionFact[];
  readonly #cache = new V2SessionCache();
  #index: import("@otk/harness").SessionIndexView = new SessionIndex();
  #running = new Map<string, number>();
  #activityReview?: Promise<void>;
  #activityReviewGuard?: ReturnType<typeof createSerializedReview>;
  #finished = new Map<string, TerminalEvidence>();
  #deliveries?: DeliveryBackfill;
  #deliveryJoin?: DeliveryJoin;
  #deliveryParents = new Set<string>();
  #version = "";
  #generation = 0;
  #publicationEpoch = 0;
  #lists = new V2SessionLists();
  #activityCurrent = false;
  #observation = 0;
  #helperListener?: () => void;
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
      !!this.#sink &&
      !!this.#cache.row(id),
    (id) => this.#sink ? this.#cache.row(id)?.attention.errorState : undefined,
  );
  constructor(
    readonly config: OpencodeV2ServerConfig,
    publication: import("@otk/harness").TranscriptIngress,
    initial?: DiscoveredService,
    readonly diagnostic: (error: unknown) => void = () => {},
    fetcher: typeof fetch = fetch,
    reads?: ProviderReadPort,
    dispatch?: (pressure: import("@otk/harness").EventDispatchPressure) => void,
    readonly phase?: (phase: string) => void,
  ) {
    const digest = this.digest = reads && "start" in reads
      ? reads as DigestPort
      : undefined;
    this.#version = initial?.version ?? "";
    let diagnosed: string | undefined;
    this.stream = new V2Stream(
      {
        admission: (signal, lane) =>
          digest?.admission?.(signal, lane) ?? Promise.resolve(() => {}),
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
        history: (_client, signal, generation) =>
          this.#publishHistory(signal, generation),
        event: (event, client, signal, generation, replay) =>
          this.#event(event, client, signal, generation, replay),
        connected: (client, generation) => {
          this.phase?.("v2-generation-ready");
          this.#activityCurrent = true;
          this.#version = client.service.version;
          this.#generation = generation;
          this.providers.tools?.retire();
          this.#lists.reset();
          this.catalogs?.reset();
          config.report.status({
            state: "connected",
            runtimeVersion: this.#version,
          });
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
          this.#activityReview = reviewActivity(
            client.signal,
            async () => {
              if (this.#running.size || this.#shells.sessions().length) {
                await review.run();
              }
            },
            config.activityReviewMs,
          );
        },
        disconnected: (generation) => {
          this.#publicationEpoch++;
          this.#activityReviewGuard?.cancel();
          this.#activityReviewGuard = undefined;
          this.#refresh?.cancel();
          this.#metadataRefresh.clear();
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
            this.#upsert({
              ...entry,
              activityAuthority: "stale",
            });
          }
          this.#closeReportStream();
          config.report.status({ state: "reconnecting" });
        },
        diagnostic,
        dispatch: dispatch
          ? (pressure) =>
            dispatch({ ...pressure, refresh: this.#refresh?.pressure })
          : undefined,
      },
      { ...config.harness, ...config.messages, heartbeattimeout: 45 },
      fetcher,
      digest?.admission?.bind(digest),
    );
    this.transcript = new Transcript({
      publication,
      reports: {
        port: config.report,
        stream: () => this.#reportStream,
      },
      client: () => this.stream.readClient,
      policy: config.messages,
      digest,
      content: (id, event, clock) => this.#sink?.content(id, event, clock),
      heldRepair: (id, target) => this.#sink?.heldRepair?.(id, target),
      recoveredFailure: (id, failure) => this.#errors.enrich(id, failure),
      invalidated: (value) => this.#sink?.invalidate(value),
      diagnostic,
      summaries: (id, turns) => {
        const entry = this.#index.snapshotEntry(id);
        return Object.fromEntries(
          turns.flatMap((turn) =>
            entry?.digest.turns[turn] ? [[turn, entry.digest.turns[turn]]] : []
          ),
        );
      },
      helper: (id) => this.#index.helper(id),
      requestHelper: digest
        ? (id) =>
          digest.observe(this.#generation, [{
            sessionID: id,
            revision: 0,
            reason: "helper-hint",
          }])
        : undefined,
      agents: (directory, signal) =>
        this.catalogs
          ? this.catalogs.catalogs.get(directory, "agents", signal)
          : this.stream.client.read(
            (api) => api.agent.list({ location: { directory } }, { signal }),
            signal,
            "interactive",
          ).then((result) => mapAgents(result.data)),
    });
    const digestCapabilities: Capabilities = digest
      ? {
        usage: {
          getUsage: async (
            id: string,
            turnID: string,
            signal?: AbortSignal,
          ) => {
            ids.decode(id);
            const clock = this.transcript.replay.clock(id),
              version = this.transcript.replay.version(id);
            const value = await digest.detail(
              id,
              turnID,
              signal ?? new AbortController().signal,
            );
            return { ...value, clock, version };
          },
        },
        digests: {
          scope: (
            owner: string,
            value: { directory?: string; sessions: string[] },
          ) => digest.scope(owner, value),
          release: (owner: string) => digest.release(owner),
        },
      }
      : {};
    if (config.digest && config.catalogs) {
      this.catalogs = new V2Catalogs(
        () => this.stream.client,
        async (id, signal) =>
          (await this.stream.client.read(
            (api) => api.session.get({ sessionID: ids.decode(id) }, { signal }),
            signal,
            "interactive",
          )).location.directory,
        config.digest,
        { ...config.catalogs, requestms: config.harness.requestms },
        diagnostic,
        reads,
      );
    }
    const readPendingClient = () => this.stream.readClient;
    this.pending = new V2Pending(
      () => this.stream.client,
      function directRequestOnly() {
        return undefined;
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
    );
    this.prompts = new V2Prompt(
      () => this.stream.client,
      config.attachments,
      (id, operation) =>
        this.#shells.interrupt(this.stream.client, id, operation),
      (id, messageID, origin) =>
        this.transcript.submission(id, messageID, origin),
      this.transcript.reader,
    );
    const catalogCapabilities: Capabilities = this.catalogs
      ? {
        agents: this.catalogs.agents,
        models: this.catalogs.models,
        files: this.catalogs.files,
        catalogs: {
          watch: (directory, listener, signal, files) =>
            this.catalogs!.watch(directory, listener, signal, files),
          demand: (directory, demand, signal) =>
            this.catalogs!.demand(directory, demand, signal),
          refresh: (directory, signal, kinds) =>
            this.catalogs!.refresh(directory, signal, kinds),
        },
        ...(this.catalogs.history ? { history: this.catalogs.history } : {}),
        // Catalog metadata remains available. V2 cannot materialize MCP URI inputs.
      }
      : {};
    const tools = config.externalTools && new ExternalToolSignIns(
      config.externalTools,
      () => this.#generation,
      () => this.providers.changed(),
    );
    this.providers = new V2Providers(
      () => this.stream.client,
      config.claude,
      this.catalogs && (async ({ directory }, signal) => {
        const resolved = directory ?? (await this.stream.client.read(
          (api) => api.location.get({}, { signal }),
          signal,
          "interactive",
        )).directory;
        return this.catalogs!.readAgentModels(resolved, signal);
      }),
      tools,
    );
    const capabilities: Capabilities = {
      ...(digest ? { images: imageReads(digest) } : {}),
      providers: this.providers,
      ...(tools ? { externalTools: tools } : {}),
      revertCommit: this.transcript.revertCommit,
      "shell.terminate": {
        terminate: (id, shellID, operation) =>
          this.#shells.terminate(this.stream.client, id, shellID, operation),
        lookupOwner: (id, shellID, signal) =>
          this.#shells.lookupOwner(this.stream.client, id, shellID, signal),
      },
      projectEdit: projectEditor(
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
      ),
      ...digestCapabilities,
      ...catalogCapabilities,
      source: {
        getSource: (id, ref, signal) =>
          this.transcript.source(
            id,
            ref,
            signal ?? new AbortController().signal,
          ),
      },
      promptDelivery: true,
      prompt: {
        delivery: v2PromptDelivery,
        prompt: (input, operation) =>
          this.#action(
            input.sessionID,
            "prompt",
            operation,
            () =>
              this.#admit(input.sessionID, () =>
                this.prompts.prompt(input, operation)),
          ),
        abort: (id, operation) => this.prompts.abort(id, operation),
        findSubmission: (id, messageID, signal) =>
          this.prompts.findSubmission(id, messageID, signal),
        checkSubmission: (id, messageID, signal) =>
          this.prompts.checkSubmission(id, messageID, signal),
        withdraw: (id, messageID, operation) =>
          this.prompts.withdraw(id, messageID, operation),
      },
      permissions: this.pending.permissions,
      forms: this.pending.forms,
      questions: this.pending.questions,
      commands: commands(
        () => this.stream.client,
        config.attachments,
        this.catalogs
          ? (id, signal) => this.catalogs!.listCommands(id, signal)
          : undefined,
      ),
      ...sessionActions({
        client: () => this.stream.client,
        observeResult: (client, operation) => {
          const handoff = this.#nativeResult(client.signal, operation);
          // Metadata actions publish terminal facts, never execution ownership.
          return (raw) =>
            this.#publishResult(
              raw,
              handoff,
              (row, current) => this.#upsert(row, undefined, current),
              this.#metadata(raw, this.#running.has(raw.id)),
            );
        },
        removed: async (client, id, operation) => {
          const handoff = this.#nativeResult(client.signal, operation);
          const native = ids.decode(id);
          // Preserve last-known metadata without blocking a lifetime mutation
          // behind unrelated finite reads (for example a delayed seen lookup).
          const metadata = this.#cache.row(id) ?? this.#metadata(
            await handoff.wait(client.read(
              (api) =>
                api.session.get({ sessionID: native }, {
                  signal: operation?.signal,
                }),
              operation?.signal,
              "interactive",
            )),
            this.#running.has(native),
          );
          if (metadata.id !== id) {
            throw new OperationFailure(
              "unavailable",
              "session.unconfirmed",
              undefined,
            );
          }
          handoff.requireCurrent();
          const intent = crypto.randomUUID(), generation = this.#generation;
          if (digest) {
            await handoff.wait(
              digest.deleteIntent(id, intent, "begin", generation),
            );
          }
          handoff.requireCurrent();
          try {
            await client.effect(
              (api) => api.session.remove({ sessionID: native }),
              operation,
            );
          } catch (error) {
            if (digest && handoff.current()) {
              await handoff.wait(
                digest.deleteIntent(id, intent, "failed", generation),
              );
            }
            throw error;
          }
          if (!handoff.current()) return;
          if (digest) {
            await handoff.wait(
              digest.deleteIntent(id, intent, "confirmed", generation),
            );
          }
          await handoff.wait(
            this.#deleted(id, metadata, generation, handoff.current),
          );
        },
      }),
    };
    // Session command diagnostics share one owner with native execution events.
    // Wrapping the capability lifetime keeps independent HTTP and event provenance.
    if (capabilities.shell) {
      const shell = capabilities.shell;
      capabilities.shell = {
        shell: (input, operation) =>
          this.#action(
            input.sessionID,
            "shell",
            operation,
            () => shell.shell(input, operation),
          ),
      };
    }
    if (capabilities.commands) {
      const commands = capabilities.commands;
      capabilities.commands = {
        ...commands,
        command: (input, operation) =>
          this.#action(
            input.sessionID,
            "command",
            operation,
            () => commands.command(input, operation),
          ),
      };
    }
    if (capabilities.sessionActions) {
      const actions = capabilities.sessionActions;
      capabilities.sessionActions = {
        ...actions,
        compact: (id, model, operation) =>
          this.#action(
            id,
            "compact",
            operation,
            () => actions.compact(id, model, operation),
          ),
      };
    }
    this.capabilities = Object.freeze(capabilities);
    const version = () => this.#version;
    this.core = {
      reserveSessionID: () => ids.reserve(),
      kind: "opencode-v2-server",
      get version() {
        return version();
      },
      start: async (sink) => {
        if (this.#sink) {
          throw new HarnessError("started", "Harness is already started");
        }
        this.#index = sink.index ?? new SessionIndex();
        this.#helperListener = this.#index.observeDigest((id) => {
          const summary = this.#index.helper(id);
          if (summary) this.transcript.helper(id, summary);
        });
        this.#sink = sink;
        if (digest) {
          this.#deliveryJoin = new DeliveryJoin(
            digest,
            (id, fact) => this.#applyDelivered(id, fact),
            this.diagnostic,
            config.digest?.publishrows,
            (id) => this.#cache.deliveryTarget(id),
          );
        }
        this.transcript.start();
        config.report.status({
          state: "connecting",
          runtimeVersion: this.#version || undefined,
          capabilities: ["permissions.feed", "questions.feed", "forms.feed"],
        });
        try {
          await digest?.start();
          // Stop can already have retired the stream while the worker opened.
          if (this.#sink !== sink) {
            throw new StoppedError("Opencode V2 bootstrap stopped");
          }
          this.phase?.("digest-worker-online");
          await this.stream.start();
        } catch (error) {
          // Once stop retires the sink, it owns both cleanup paths.
          if (this.#sink === sink) {
            await this.stream.stop();
            await digest?.stop();
            if (this.#sink === sink) {
              this.#closeReportStream();
              this.#sink = undefined;
            }
          }
          throw error;
        }
      },
      stop: async () => {
        tools?.retire();
        publication.ownerLost();
        // Retire the publication port synchronously before joining any read.
        this.#sink = undefined;
        this.#closeReportStream();
        this.#projectInventory.clear();
        await this.#deliveries?.stop();
        this.#deliveries = undefined;
        await this.#deliveryJoin?.stop();
        this.#deliveryJoin = undefined;
        this.#deliveryParents.clear();
        this.#errors.reset();
        await this.catalogs?.stop();
        this.#helperListener?.();
        this.#helperListener = undefined;
        await this.stream.stop();
        this.#activityReviewGuard?.cancel();
        this.#activityReviewGuard = undefined;
        await this.#activityReview;
        await this.#refresh?.stop();
        await this.transcript.stop();
        await digest?.stop();
        await this.prompts.stop();
        this.pending.clear();
        this.#running.clear();
        this.#shells.clear();
        this.#finished.clear();
        this.#cache.clear();
      },
      subscriptions: (id, count) => {
        this.transcript.subscriptions(id, count);
        if (count) this.#reportPendingCoverage(id);
        if (!count) this.#errors.release(id);
      },
      holdTranscript: (id, held) => this.transcript.hold(id, held),
      resumeTranscript: (id, from) => this.transcript.replay.since(id, from),
      hydrate: (keys, signal = new AbortController().signal) =>
        this.#hydrate(keys, signal),
      completeIdentityLookup: true,
      identities: async (keys, signal, priority = "user") => {
        keys.forEach(ids.decode);
        if (digest) {
          return await digest.read("identity.batch", { ids: [...keys] }, {
            owner: `identity:${crypto.randomUUID()}`,
            priority,
            signal,
          });
        }
        const result = [];
        const batch = [...new Set(keys)].map((key) => ({
          key,
          native: ids.decode(key),
        }));
        for (const { key, native } of batch) {
          try {
            const raw = await this.stream.client.read(
              (api) =>
                api.session.get({
                  sessionID: native,
                }, { signal }),
              signal,
              priority === "background" ? "background" : "interactive",
            );
            signal?.throwIfAborted();
            if (raw.id !== native) throw new Error("Native identity mismatch");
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
      },
      getSession: async (id, signal, purpose) => {
        const native = ids.decode(id);
        if (purpose === "destination") {
          return await this.#destinationSession(native, signal);
        }
        if (purpose === "send") {
          const client = this.stream.client;
          const raw = await client.read(
            (api) => api.session.get({ sessionID: native }, { signal }),
            signal,
            "control",
          );
          this.#observeSessionLocation(id, raw.location);
          return await revertSession(client, raw, signal);
        }
        const client = this.stream.readClient;
        const raw = await readSessionActivity(
          client,
          native,
          signal,
          "interactive",
        );
        this.#observeSessionLocation(id, raw.location);
        this.transcript.observe(raw);
        return this.#sessionErrors(
          await revertSession(client, raw, signal),
        );
      },
      listSessions: async (input, signal = new AbortController().signal) => {
        if (input.parentID) ids.decode(input.parentID);
        const handoff = this.#nativeResult(signal);
        const result = digest
          ? await digest.read("sessions.list", input, {
            owner: `sessions:${crypto.randomUUID()}`,
            priority: "user",
            signal,
          })
          : await this.#lists.readFrom(input, signal, () => ({
            client: this.stream.client,
            db: undefined,
          }));
        for (const row of result.items) await this.#mergeResult(row, handoff);
        handoff.requireCurrent();
        return {
          ...result,
          items: result.items.map((row) =>
            (handoff.sink?.index
              ? handoff.index.getMetadata(row.id)
              : this.#cache.row(row.id)) ?? row
          ),
        };
      },
      listChildren: async (id, signal) => {
        const client = this.stream.client;
        const handoff = this.#nativeResult(client.signal, undefined, signal);
        const native = ids.decode(id),
          result: ContentSession[] = [],
          seen = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.read(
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
          for (const raw of page.data) {
            await this.#mergeResult(metadata(raw), handoff);
            result.push(this.#sessionErrors(session(raw)));
          }
          handoff.requireCurrent();
          const next = page.cursor.next;
          if (next && (seen.has(next) || !page.data.length)) {
            throw new Error("Child cursor did not advance");
          }
          if (next) seen.add(next);
          cursor = next ?? undefined;
        } while (cursor);
        return result;
      },
      listMessages: async (id, input, signal) => {
        if (input.retryRecovery) this.transcript.recovery.retry(id);
        await this.#errors.retryHistory(id);
        const decorate = (page: import("@otk/protocol").MessagePage) => ({
          ...page,
          ...(page.session
            ? { session: this.#sessionErrors(page.session) }
            : {}),
        });
        return decorate(
          await this.transcript.page(
            id,
            input?.before,
            signal,
            input?.publish
              ? (page) => input.publish!(decorate(page))
              : undefined,
            input.foreground,
          ),
        );
      },
      retainArchiveWitness: (id, messageIDs) =>
        this.transcript.retainArchiveWitness(id, messageIDs),
      snapshotMessages: (id, input, signal) =>
        this.transcript.snapshot(id, input.before, signal, input.scope),
      createSession: async (input, operation) => {
        const client = this.stream.client;
        const handoff = this.#nativeResult(client.signal, operation);
        const parentID = input.parentID === undefined
          ? undefined
          : ids.decode(input.parentID);
        if (parentID !== undefined) {
          const parent = await handoff.wait(client.read(
            (api) =>
              api.session.get({ sessionID: parentID }, {
                signal: operation?.signal,
              }),
            operation?.signal,
            "interactive",
          ));
          if (parent.location.directory !== input.directory) {
            throw new HarnessError(
              "params",
              "Child session directory must match its parent",
            );
          }
        }
        handoff.requireCurrent();
        const raw = await client.effect(
          (api) =>
            api.session.create({
              ...(input.correlation?.kind === "identity"
                ? { id: ids.decode(input.correlation.key) }
                : {}),
              ...(parentID === undefined
                ? { location: { directory: input.directory } }
                : { parentID }),
              ...(input.title === undefined ? {} : { title: input.title }),
            }),
          operation,
        );
        await this.#publishResult(
          raw,
          handoff,
          (row, current) => this.#merge(row, current),
        );
        return session(raw);
      },
    };
  }
  async #destinationSession(native: string, signal?: AbortSignal) {
    const client = this.stream.readClient;
    const handoff = this.#nativeResult(client.signal, undefined, signal);
    const raw = await client.read(
      (api) => api.session.get({ sessionID: native }, { signal }),
      signal,
      "interactive",
    );
    signal?.throwIfAborted();
    if (raw.id !== native) throw new Error("Native identity mismatch");
    this.#observeSessionLocation(ids.encode(raw.id), raw.location);
    const accepted = handoff.fillMetadata(
      metadata(raw),
      (row) => this.#publishMetadata(row),
    );
    signal?.throwIfAborted();
    handoff.requireCurrent();
    if (!accepted) {
      throw new OperationFailure(
        "unavailable",
        "session.unconfirmed",
        undefined,
      );
    }
    return session(raw);
  }
  #nativeResult(
    signal?: AbortSignal,
    operation?: OperationContext,
    caller?: AbortSignal,
  ) {
    const sink = this.#sink,
      index = this.#index,
      cache = this.#cache,
      generation = this.#generation;
    const epoch = this.#publicationEpoch;
    const current = () =>
      !!sink && this.#sink === sink && this.#index === index &&
      this.#generation === generation && this.#publicationEpoch === epoch &&
      !signal?.aborted && !operation?.signal.aborted && !caller?.aborted;
    const wait: OperationContext["wait"] = operation?.wait ??
      ((value) => value);
    const present = (id: string) =>
      !!(sink?.index ? index.getMetadata(id) : cache.row(id));
    return {
      index,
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
      publish(row: SessionMetadata, apply: () => void): boolean {
        if (!current()) return false;
        apply();
        return current() && present(row.id);
      },
      fillMetadata: (
        row: SessionMetadata,
        publish?: (entry: SessionMetadata) => void,
      ): boolean => {
        if (!current()) return false;
        if (present(row.id)) return true;
        if (publish) publish(row);
        else this.#publishMetadata(row, current);
        return current() && present(row.id);
      },
    };
  }
  #publishResult(
    raw: NativeSession,
    handoff: {
      current(): boolean;
      publish(row: SessionMetadata, apply: () => void): boolean;
    },
    publish: (row: SessionMetadata, current: () => boolean) => void,
    row = metadata(raw),
  ): void {
    const accepted = handoff.publish(row, () => {
      this.#observeSessionLocation(row.id, raw.location);
      this.transcript.observe(raw);
      publish(row, handoff.current);
    });
    if (!accepted && handoff.current()) {
      throw new OperationFailure(
        "unavailable",
        "session.unconfirmed",
        undefined,
      );
    }
    // A retired stream must not publish, but the exact native effect outcome
    // can still reach Core's independent admission and receipt checkpoint.
  }
  #mergeResult(
    row: SessionMetadata,
    handoff: {
      current(): boolean;
      requireCurrent(): void;
      publish(row: SessionMetadata, apply: () => void): boolean;
    },
  ): void {
    handoff.publish(row, () => this.#merge(row, handoff.current));
    handoff.requireCurrent();
  }
  #closeReportStream(): void {
    const stream = this.#reportStream;
    this.#reportStream = undefined;
    if (stream) this.config.report.close({ stream });
  }

  async readProjects(signal: AbortSignal): Promise<NativeProjectListResult> {
    const result = await this.digest?.projects?.(this.#generation, signal);
    const seeds = result?.projects ?? [];
    const reported = reportedProjects(seeds);
    this.#projectInventory.observe(
      reported.projects,
      undefined,
      observedProjectFacts(seeds),
    );
    return reported;
  }

  async readPageFacts(
    id: SessionID,
    before?: string,
    signal?: AbortSignal,
    foreground?: boolean,
  ): Promise<import("./transcript-reports.ts").V2PageFacts> {
    await this.#errors.retryHistory(id);
    const page = await this.transcript.readPageFacts(
      id,
      before,
      signal,
      foreground,
    );
    return { ...page, session: this.#sessionErrors(page.session) };
  }

  async readReportedSession(
    id: SessionID,
    signal: AbortSignal,
  ): Promise<SessionFact> {
    const sessionID = ids.decode(id);
    function readScalar(api: OpenCodeClient) {
      return api.session.get({ sessionID }, { signal });
    }
    const raw = await this.stream.readClient.read(
      readScalar,
      signal,
      "interactive",
    );
    this.#observeSessionLocation(id, raw.location);
    return reportedSessionRead(session(raw));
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
    seeds: Parameters<typeof reportedProjects>[0],
    directory?: string,
  ): void {
    const stream = this.#reportStream;
    if (!stream) return;
    const { projects, directories } = reportedProjects(seeds);
    this.#projectInventory.observe(
      projects,
      directory,
      observedProjectFacts(seeds),
    );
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
  #upsert(
    entry: SessionMetadata,
    errors = this.#errors.snapshot(entry.id),
    current?: () => boolean,
    options?: { deliveryJoined?: boolean; deferBackfill?: Set<string> },
  ): void {
    if (!this.#sink) return;
    const terminal = latestTerminal(
      this.#finished.get(entry.id),
      entry.activity,
    );
    if (terminal.terminal) this.#finished.set(entry.id, terminal);
    const nativeID = ids.decode(entry.id), run = this.#running.get(nativeID);
    const terminalShells = this.#shells.terminals(nativeID);
    const runID = run === undefined ? undefined : `execution:${run}`;
    const startedAt = runID
      ? [entry, this.#cache.row(entry.id)].map((row) =>
        row?.activity?.work?.items?.find((item) => item.id === runID)?.startedAt
      ).find((start) => start !== undefined)
      : undefined;
    entry = {
      ...entry,
      activity: {
        ...terminal,
        completion: this.#completion.get(entry.id),
        delivered: this.#delivered(entry),
        work: {
          keys: [
            ...(runID ? [runID] : []),
            ...this.#shells.keys(nativeID),
          ],
          fresh: this.#activityCurrent,
          shellsComplete: this.#activityCurrent,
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
        },
      },
      attention: {
        ...entry.attention,
        errorState: errors,
        error: sessionErrorMessage(errors),
      },
    };
    this.#publishMetadata(entry, current);
    // A session admitted after bootstrap joins its location's known request
    // coverage; bootstrap batches report theirs once the inventory commits.
    if (!this.#sessionBatch && !this.#coverageReported.has(entry.id)) {
      this.#reportPendingCoverage(entry.id);
    }
    const delivered = entry.activity?.delivered;
    const covered = deliveryCoversTerminal(entry.parentID, terminal, delivered);
    if (
      entry.parentID && terminal.terminal && !covered &&
      !options?.deliveryJoined
    ) {
      this.#deliveryJoin?.request([entry.id]);
    }
    if (
      entry.parentID && terminal.terminal && !covered &&
      !this.#deliveryParents.has(entry.parentID)
    ) {
      if (options?.deferBackfill) {
        options.deferBackfill.add(entry.parentID);
      } else {
        this.#deliveryParents.add(entry.parentID);
        this.#deliveries?.request(entry.parentID);
      }
    }
  }
  #publishMetadata(
    entry: SessionMetadata,
    current?: () => boolean,
  ): void {
    if (!this.#sink || current && !current()) return;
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
  /** Delivery is the digest store's durable fact. A digest-joined row updates
   * it; inventory rows without a delivery field keep the last joined fact. */
  #delivered(entry: SessionMetadata) {
    const published = this.#cache.row(entry.id);
    return entry.activity?.delivered ?? published?.activity?.delivered;
  }
  #applyDelivered(
    id: string,
    fact: import("@otk/protocol").DeliveredEvidence | undefined,
  ): void {
    const entry = this.#cache.row(id);
    if (
      !entry || JSON.stringify(entry.activity?.delivered) ===
        JSON.stringify(fact)
    ) return;
    this.#publishMetadata({
      ...entry,
      activity: {
        ...entry.activity,
        delivered: fact,
        terminalOrigin: "historical",
      },
    });
  }
  #sessionErrors(value: ContentSession): ContentSession {
    const errorState = this.#errors.snapshot(value.id);
    return { ...value, errorState, error: sessionErrorMessage(errorState) };
  }
  async #action<T>(
    id: string,
    kind: NonNullable<ErrorObservation["operation"]> | "prompt",
    operation: import("@otk/protocol").OperationContext | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    const token = this.#errors.begin(
      id,
      kind === "prompt" ? undefined : kind,
      operation?.key.key,
    );
    try {
      return await run();
    } catch (cause) {
      const error =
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
            origin: operation?.key.origin,
            target: {
              sessionID: id,
              label: this.#cache.label(id),
            },
            outcome: error.outcome,
          },
        };
        const message = requestFailureRecord(id, failure);
        // Resolving the retained record's native anchor borrows the digest
        // scheduler. Release the interactive turn just as for native I/O.
        const retained = this.transcript.failure(message, operation?.signal);
        await (operation?.wait ? operation.wait(retained) : retained);
        const part = message.parts[0];
        if (part.kind === "external") retainedFailure = part.failure;
        if (error.facts && part.kind === "external") {
          error.facts.record = part.failure?.facts?.record;
          error.facts.origin = failure.facts.origin;
        }
      }
      // An actual HTTP rejection has independent HTTP provenance, not an
      // invented native execution event. Its observation borrows the retained
      // record's diagnostic and facts so every origin has a displayed pointer.
      if (
        !operation?.signal.aborted && this.#sink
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
                diagnosticID: crypto.randomUUID(),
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
  #merge(
    row: SessionMetadata,
    active?: () => boolean,
    options?: { deliveryJoined?: boolean; deferBackfill?: Set<string> },
  ): void {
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
        status: this.#running.has(native) || this.#shells.busy(native)
          ? "busy"
          : this.#activityCurrent
          ? "idle"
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
      active,
      options,
    );
  }
  #execution(
    entry: SessionMetadata,
    ended?: number,
    _alreadyObserved = false,
    current?: () => boolean,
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
    this.#upsert(entry, undefined, current);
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
    NonNullable<NonNullable<SessionMetadata["activity"]>["completion"]>
  >();
  #completionReads = new Map<string, { terminal: number }>();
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
    if (
      !terminal || this.#completionCandidates.get(id) !== terminal ||
      entry?.activity?.outcome !== "succeeded" ||
      this.#admissions.get(id)?.size ||
      this.#hasNativeAdmission(id) ||
      this.#running.has(sid) || this.#shells.busy(sid) ||
      this.#completion.get(id)?.confirmed === terminal ||
      this.#completionReads.get(id)?.terminal === terminal
    ) return;
    this.#completionInput(id, ["native-confirmation"]);
    // A previous terminal's wait can span the successor execution. Its
    // completion must neither suppress nor retire this terminal's proof.
    const read = { terminal };
    this.#completionReads.set(id, read);
    const current = () =>
      this.#completionReads.get(id) === read && !signal.aborted;
    void (async () => {
      // The coordinator owns the final drain, including late wakes. Jobs
      // remain on this roster through enqueue+wake, not just process exit.
      await client.settled(sid);
      if (!current()) return;
      const jobs = await client.read(
        (api) => api.experimental.job.list({ sessionID: sid }, { signal }),
        signal,
        "background",
      );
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
      if (!current() || latest?.activity?.terminal !== terminal) return;
      const continuation = [
        ...(inbox.state === "available"
          ? inbox.items.filter((item) => !parkedShellResult(item))
            .map(({ id, delivery }) => `queued:${delivery}:${id}`)
          : []),
        ...(active[sid] ? ["native-start"] : []),
      ];
      // A durable job record can survive the execution that wrote it. It can
      // leave a result unconfirmed, but is not proof that the parent is active.
      const pending = [
        ...continuation,
        ...jobs.map((job) => {
          const live = job.status === "running" &&
            (job.kind === "subagent"
              ? active[job.childSessionID] !== undefined
              : job.kind === "shell" &&
                this.#shells.keys(sid).includes(job.shellID));
          return live ? `result:${job.id}` : `unconfirmed-result:${job.id}`;
        }),
        ...(millis(native.time.busy) > terminal ? ["native-start"] : []),
      ];
      this.#completion.set(id, {
        pending,
        continuation,
        ...(inbox.state === "available" && !pending.length &&
            metadata(native).activity?.terminal === terminal
          ? { confirmed: terminal }
          : {}),
      });
      this.#upsert(latest);
    })().catch((error) => {
      if (!current()) return;
      this.#completionInput(id);
      if (!(error instanceof V2MissingSession)) this.diagnostic(error);
    }).finally(() => {
      if (this.#completionReads.get(id) === read) {
        this.#completionReads.delete(id);
      }
    });
  }
  async #hydrate(
    wanted: readonly string[],
    signal: AbortSignal,
  ): Promise<void> {
    // Retained references from an unproven provider transition remain user data,
    // not native V2 identities. Optional hydration must not block valid keys.
    wanted = wanted.filter(ids.is);
    if (!wanted.length) return;
    const handoff = this.#nativeResult(signal);
    if (this.digest?.hydrate) {
      await this.digest.hydrate(wanted, signal);
      signal.throwIfAborted();
      const keys = new Set(wanted);
      for (const key of keys) {
        const row = handoff.index.getMetadata(key);
        if (row) {
          await this.#mergeResult(row, handoff);
          if (row.parentID) keys.add(row.parentID);
        }
      }
      handoff.requireCurrent();
      return;
    }
    const client = this.stream.client;
    const remaining = [...new Set(wanted)], seen = new Set<string>();
    while (remaining.length) {
      signal.throwIfAborted();
      const key = remaining.shift()!;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const raw = await readSessionActivity(
          client,
          ids.decode(key),
          signal,
          "background",
        );
        await this.#mergeResult(metadata(raw), handoff);
        if (raw.parentID) remaining.push(ids.encode(raw.parentID));
      } catch (error) {
        if (!(error instanceof V2MissingSession)) throw error;
      }
    }
    handoff.requireCurrent();
  }
  async #deleted(
    id: string,
    metadata: SessionMetadata | undefined,
    generation: number,
    current: () => boolean,
  ): Promise<void> {
    if (!current()) return;
    const transcript = this.transcript.deleted(id, current);
    const history = this.#errors.remove(id);
    const native = ids.decode(id);
    this.#refresh?.forget(`session:${native}`);
    this.#metadataRefresh.delete(native);
    this.pending.retireSession(native);
    await Promise.all([history, transcript]);
    if (!current()) return;
    this.#shells.retire(ids.decode(id));
    this.#running.delete(ids.decode(id));
    this.#finished.delete(id);
    this.#completion.delete(id);
    this.#completionReads.delete(id);
    this.#completionCandidates.delete(id);
    this.#admissions.delete(id);
    this.#lists.invalidate();
    this.#cache.remove(id);
    if (this.digest) {
      await this.digest.deleted(generation, id, Date.now(), metadata);
    } else if (this.#reportStream) {
      this.config.report.sessions({
        stream: this.#reportStream,
        remove: [id as SessionID],
      });
    }
  }
  #metadata(raw: SessionFacts, busy: boolean): SessionMetadata {
    busy ||= this.#shells.busy(raw.id);
    const mapped = metadata(raw);
    return {
      ...mapped,
      status: busy ? "busy" : "idle",
      activityAuthority: "current",
      activity: {
        ...mapped.activity,
        // The running token can be observation-time fallback. Only the native
        // busy clock establishes this run's start for elapsed presentation.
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
      this.#sink?.historyStarted?.();
      await this.#activityReview;
      await this.#refresh?.stop();
      this.#metadataRefresh.clear();
      this.#activeRead = undefined;
      this.#refresh = new EventRefresh(
        signal,
        (error) => this.stream.reconnect(error),
      );
      await this.#deliveries?.stop();
      this.#deliveries = undefined;
      this.#deliveryParents.clear();
    }
    const changes = this.#inventoryChanges = new Map<
      string,
      PendingRoute | undefined
    >();
    const protectedRequests = (kind: PendingRoute["kind"]) =>
      new Set(
        [...changes.values()].filter((row) => row?.kind === kind).map((row) =>
          row!.id
        ),
      );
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
    const projects = await this.digest?.projects?.(generation, signal);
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
      ...(this.#sink?.retainedSessions ?? []).filter((id) => ids.is(id)).map((
        id,
      ) => ids.decode(id)),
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
                (api) => api.permission.request.list({ location }, { signal }),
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
                const forms = rows as Parameters<V2Pending["replaceForms"]>[1];
                inventories.push(() =>
                  this.pending.replaceForms(
                    location,
                    forms.filter((row) => this.#acceptsPending(row.sessionID)),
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
    const sessions: SessionFacts[] = [];
    const hydrated = new Set<string>();
    if (this.digest) {
      let keys = [...owners].map(ids.encode);
      while (keys.length) {
        const rows = await this.digest.read("opcv2.sessions", { ids: keys }, {
          owner: `resync:${generation}`,
          priority: "attention",
          signal,
        });
        keys.forEach((key) => hydrated.add(ids.decode(key)));
        keys = [];
        for (const row of rows) {
          sessions.push(row);
          if (row.parentID && !hydrated.has(row.parentID)) {
            keys.push(ids.encode(row.parentID));
          }
        }
      }
    }
    for (const id of owners) {
      if (hydrated.has(id)) continue;
      hydrated.add(id);
      try {
        const raw = await readSessionActivity(client, id, signal, "activity");
        sessions.push(raw);
        if (raw.parentID && !hydrated.has(raw.parentID)) {
          owners.add(raw.parentID);
        }
      } catch (error) {
        signal.throwIfAborted();
        this.diagnostic(error);
      }
    }
    signal.throwIfAborted();
    const transcriptCommit = reconnect
      ? await this.transcript.resync(client, signal)
      : undefined;
    this.phase?.("v2-owner-and-transcript-resync-read");
    return async (current = () => true) => {
      signal.throwIfAborted();
      if (!current()) return;
      this.#generation = generation;
      this.#reportStream ??= this.config.report.open({}).stream;
      if (this.digest && !this.#deliveries) {
        this.#deliveries = new DeliveryBackfill(
          this.digest,
          (parent, updates, reset, invalidated) => {
            if (generation !== this.#generation || !this.#sink) return;
            const dirty = new Set([
              ...invalidated,
              ...updates.map((row) => row.id),
            ]);
            if (reset) {
              for (const id of this.#cache.children(parent)) dirty.add(id);
            }
            this.#deliveryJoin?.request(dirty);
          },
          this.diagnostic,
        );
      }
      this.#activityCurrent = true;
      this.#shells.replace(shells);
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
      if (this.#inventoryChanges === changes) {
        this.#inventoryChanges = undefined;
      }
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
      const currentSeeds = () =>
        !signal.aborted && generation === this.#generation && current();
      if (!currentSeeds()) return;
      this.#reportProjects(projects?.projects ?? []);
      this.phase?.("v2-project-seeds-published");
      await applyStartupChunks(
        sessions,
        { ...this.#startupBudget(), cpu: 1 },
        signal,
        (rows) =>
          this.#publishSessionBatch(() => {
            for (const raw of rows) {
              if (!this.#errors.accepts(ids.encode(raw.id))) continue;
              const previous = this.#running.get(raw.id);
              if (active[raw.id]) {
                this.#running.set(
                  raw.id,
                  millis(raw.time.busy) || previous || Date.now(),
                );
              } else this.#running.delete(raw.id);
              const entry = this.#metadata(raw, !!active[raw.id]);
              const ended = previous !== undefined && !active[raw.id] &&
                  millis(raw.time.idle) > previous
                ? millis(raw.time.idle)
                : undefined;
              // Lost ownership with no newer terminal is just absence of evidence.
              this.#execution(entry, ended);
            }
          }),
      );
      if (!currentSeeds()) return;
      const hydratedIDs = new Set(sessions.map((session) => session.id));
      for (const sid of new Set([...this.#running.keys(), ...previousShells])) {
        if (!active[sid]) this.#running.delete(sid);
        if (hydratedIDs.has(sid)) continue;
        const previous = this.#cache.row(ids.encode(sid));
        if (previous) {
          this.#upsert({
            ...previous,
            status: this.#running.has(sid) || this.#shells.busy(sid)
              ? "busy"
              : "idle",
            activityAuthority: "current",
          });
        }
      }
      // Request ownership still changes when its session metadata read is
      // unavailable or its native location disappears from the loaded inventory.
      for (const entry of this.#cache.entries()) changedOwners.add(entry.id);
      for (const id of changedOwners) this.#reportPendingCoverage(id);
      for (const error of errors.values()) {
        this.config.report.status({
          problem: {
            outcome: "unavailable",
            code: error.code,
            text: error.message,
          },
        });
      }
      if (!reconnect) this.phase?.("v2-inventory-idle");
    };
  }
  #startupBudget() {
    return {
      maxRows: this.config.digest?.publishrows ?? 64,
      budgetMs: this.config.digest?.slicems ?? 8,
      cpu: this.config.digest?.cpu ?? 0.25,
    };
  }

  async #publishHistory(
    signal: AbortSignal,
    generation: number,
  ): Promise<void> {
    this.phase?.("v2-terminal-inventory-start");
    const digest = this.digest;
    const budget = this.#startupBudget();
    const current = () => !signal.aborted && generation === this.#generation;
    const deferredBackfill = new Set<string>();
    const historyOptions = {
      deliveryJoined: true,
      deferBackfill: deferredBackfill,
    };
    const apply = (rows: readonly SessionMetadata[]) => {
      if (!current()) return;
      this.phase?.("v2-historical-publication-start");
      this.#publishSessionBatch(() => {
        for (const row of rows) {
          if (!this.#errors.accepts(row.id)) continue;
          const live = this.#cache.row(row.id);
          if (this.#index.snapshotEntry(row.id)?.deleted) continue;
          if (!live) {
            this.#merge(row, undefined, historyOptions);
            continue;
          }
          const terminal = historicalTerminalDelta(
            live.activity,
            row.activity,
          );
          const delivered = row.activity?.delivered &&
              JSON.stringify(live.activity?.delivered) !==
                JSON.stringify(row.activity.delivered)
            ? row.activity.delivered
            : undefined;
          if (terminal || delivered) {
            this.#merge(
              {
                ...live,
                activity: {
                  ...live.activity,
                  ...(terminal ?? {}),
                  ...(delivered ? { delivered } : {}),
                },
              },
              undefined,
              historyOptions,
            );
          }
        }
      });
    };
    if (digest) {
      const readOptions = {
        owner: `supervision:${generation}`,
        priority: "background" as const,
        signal,
      };
      const order = new StartupTerminalOrder({
        order: "desc",
        current,
        signal,
        batch: budget.maxRows,
        snapshot: (id) => this.#index.snapshotEntry(id),
        read: (ids) =>
          digest.read("supervision.terminalsByID", { ids }, readOptions),
      });
      const chunkState = { limit: 1 };
      let after = "";
      while (current()) {
        const rows = await digest.read(
          "supervision.terminals",
          { after },
          readOptions,
        );
        signal.throwIfAborted();
        if (!current()) return;
        if (!rows.length) break;
        const ordered = await order.page(rows);
        if (!current()) return;
        await applyStartupChunks(
          ordered,
          budget,
          signal,
          apply,
          undefined,
          undefined,
          chunkState,
        );
        after = rows.at(-1)!.id;
      }
    }
    signal.throwIfAborted();
    if (!current()) return;
    this.phase?.("v2-terminal-inventory-read");
    this.phase?.("v2-historical-publication-complete");
    if (this.#reportStream) {
      this.config.report.sessions({
        stream: this.#reportStream,
        bootstrapped: true,
      });
    }
    for (const parentID of deferredBackfill) {
      if (!this.#deliveryParents.has(parentID)) {
        this.#deliveryParents.add(parentID);
        this.#deliveries?.request(parentID);
      }
    }
    this.phase?.("v2-inventory-idle");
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
        if (affected.length && this.digest?.projects) {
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
    const current = () => !signal.aborted && generation === this.#generation;
    const parked = event.type === "session.inbox.enqueued" &&
      parkedShellResult(event.data.item);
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
    if (
      this.#inventoryChanges &&
      /^(session\.(execution\.|shell\.|created$|forked$|moved$|deleted$|renamed$|metadata\.updated$|archived$|unarchived$)|shell\.)/
        .test(event.type)
    ) {
      this.#queueInventory(client, signal, generation);
    }
    if (changedID && generation === this.#generation) {
      if (
        event.type === "session.inbox.delivered" &&
        typeof event.data.inboxID === "string"
      ) {
        this.#deliveries?.record(changedID, { id: event.data.inboxID });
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
          this.#deliveries?.record(changedID, {
            id: event.data.assistantMessageID,
            call: event.data.id,
          });
        }
      }
      if (event.type.startsWith("session.revert.")) {
        this.#deliveries?.request(changedID, true);
      }
      if (
        /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)
      ) {
        const parent = this.#cache.fact(changedID)?.parentID;
        if (parent) this.#deliveries?.request(parent, true);
      }
    }
    if (changedID && event.type === "session.deleted") {
      const previous = this.#cache.row(changedID);
      const sink = this.#sink;
      await this.#deleted(
        changedID,
        previous,
        generation,
        () => !!sink && sink === this.#sink && current(),
      );
      // Population refresh belongs to the event stream, not the confirmed
      // mutation's receipt. A held read cannot delay deletion confirmation.
      if (previous && current() && sink === this.#sink) {
        this.#queueProjects([previous.directory], signal, generation);
      }
      return;
    }
    if (
      changedID &&
      /^session\.tool\.(called|progress|success|failed)$/.test(event.type)
    ) {
      this.digest?.observe(generation, [{
        sessionID: changedID,
        revision: event.durable?.seq ?? event.created ?? Date.now(),
        reason: "helper",
        messages: typeof event.data.assistantMessageID === "string"
          ? [event.data.assistantMessageID]
          : undefined,
      }]);
    }
    if (
      changedID && event.data.sessionID !== "global" &&
      /^session\.(step\.|tool\.(called|success|failed)$|usage\.updated|compaction\.|inbox\.delivered|revert\.)/
        .test(event.type)
    ) {
      this.digest?.observe(generation, [{
        sessionID: changedID,
        revision: event.durable?.seq ?? event.created ?? Date.now(),
        reason: "messages",
        messages: typeof event.data.assistantMessageID === "string"
          ? [event.data.assistantMessageID]
          : undefined,
      }]);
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
        () => this.transcript.event(event),
      );
    } else await this.transcript.event(event);
    const shell = this.#shells.event(event);
    if (shell) {
      this.#queueMetadata(
        { ...event, data: { ...event.data, sessionID: shell.sessionID } },
        client,
        signal,
        generation,
        executionFailure,
        shell.ended,
      );
      return;
    }
    if (
      /^(worktree\.(updated|resolved)|location\.shutdown)$/
        .test(event.type)
    ) {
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
    if (typeof sid !== "string" || sid === "global") return;
    if (!parked && /^session\.inbox\./.test(event.type)) {
      this.#confirmCompletion(ids.encode(sid), client, signal);
    }
    if (
      !/^session\.execution\./.test(event.type) &&
      !/^session\.(created|forked|renamed|moved|metadata\.updated|archived|unarchived|deleted|retry\.scheduled|step\.started)$/
        .test(event.type)
    ) return;
    this.#lists.invalidate();
    this.digest?.observe(generation, [{
      sessionID: ids.encode(sid),
      revision: ++this.#observation,
      reason: "metadata",
    }]);
    this.#queueMetadata(
      event,
      client,
      signal,
      generation,
      executionFailure,
    );
  }
  #queueProjects(
    directories: readonly string[],
    signal: AbortSignal,
    generation: number,
  ): void {
    for (const directory of new Set(directories)) {
      this.#refresh?.request(`project:${directory}`, async (current) => {
        if (!this.digest?.projects) return;
        const result = await this.digest.projects(
          generation,
          signal,
          undefined,
          directory,
        );
        if (current() && generation === this.#generation) {
          this.#reportProjects(result.projects, directory);
        }
      });
    }
  }
  #queueInventory(
    client: V2Client,
    signal: AbortSignal,
    generation: number,
  ): void {
    this.#refresh?.request("inventory", async (current) => {
      const commit = await this.#resync(client, signal, generation, false);
      if (current() && generation === this.#generation) await commit(current);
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
    if (execution) this.#executionRevision++;
    const value: MetadataRefresh = {
      ...previous,
      event,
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
      const active = running.length
        ? await client.read(
          (api) => api.session.active({ signal }),
          signal,
          "activity",
        )
        : {};
      if (!current() || revision !== this.#executionRevision) return;
      const shellOwners = await this.#shells.reconcile(
        client,
        signal,
        current,
        "activity",
      );
      if (!current()) return;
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
          raw = await client.read(
            (api) => api.session.get({ sessionID: sid }, { signal }),
            signal,
            "activity",
          );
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
        const completion = this.#completion.get(id);
        if (completion?.continuation?.length) {
          this.#completion.set(id, { ...completion, continuation: [] });
        }
        if (entry) this.#execution(entry);
        else shellOwners.add(sid);
      }
      for (const sid of shellOwners) {
        const entry = this.#cache.row(ids.encode(sid));
        if (!entry) continue;
        const busy = this.#running.has(sid) || this.#shells.busy(sid);
        this.#upsert({
          ...entry,
          status: busy ? entry.status === "retry" ? "retry" : "busy" : "idle",
          retry: busy ? entry.retry : undefined,
        });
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
    const raw = proven ?? await client.read(
      (api) => api.session.get({ sessionID: sid }, { signal }),
      signal,
      "control",
    );
    signal.throwIfAborted();
    const live = () =>
      !signal.aborted &&
      generation === this.#generation && current();
    if (!live()) return;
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
      terminal: value.shellEnd,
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
    if (
      /^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type) &&
      event.data.reason !== "shutdown" &&
      (event.created === undefined || event.created === ended) &&
      event.type === `session.execution.${entry.activity?.outcome}` &&
      entry.activity?.terminal === ended && ended
    ) {
      entry.activity = {
        ...entry.activity,
        terminalOrigin: "live",
        ...(entry.parentID && event.id?.startsWith("evt_")
          ? { runID: event.id.replace(/^evt_/, "msg_") }
          : {}),
        ...(executionFailure ? { terminalFailure: executionFailure } : {}),
      };
      if (
        entry.activity.outcome === "succeeded" && millis(raw.time.busy) <= ended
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
      live,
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
