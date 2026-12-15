// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  AdapterCapabilities,
  Call,
  EnvironmentView,
  MessagesSnapshotResult,
  PromptBlocked as ContractBlocked,
  PromptReceipt as ContractReceipt,
  PromptSendInput,
  ProviderModelsResult,
  Registration,
  ReportPort,
  SessionFact,
  SessionID,
  SessionModelsResult,
  Settings,
  UsageReadInput,
} from "@otk/contract";
import {
  type Harness,
  type HarnessCore,
  HarnessError,
  type HarnessSink,
  readTranscriptPage,
  type TranscriptIngress,
} from "@otk/harness";
import {
  compareTranscriptVersion,
  type ContentSession,
  isProgressCode,
  type MessagePage,
  type ModelCatalog,
  type OperationContext,
  OperationFailure,
  type PromptBlocked,
  type PromptInput,
  type PromptReceipt,
  StoppedError,
} from "@otk/protocol";
import { ReaderGenerations } from "../digest/reader-generations.ts";
import {
  createReportBridge,
  messageFactToMessage,
  type ReportBridge,
  type ReportBridgeOptions,
  sessionFactToMetadata,
} from "./bridge.ts";
import { encodeContractCheckpoint } from "./checkpoint.ts";
import {
  buildMessagePage,
  enrichPageTurns,
  foldCoveredCatchup,
  pageAgentColors,
  pagePrompt,
  PageQuestionCut,
  pageTurnBoundaries,
} from "./message-page.ts";
import {
  directoryWorkspace,
  historyEntry,
  omitUndefined,
  promptDelivery,
  promptEvidence,
  promptPartInput,
  submissionReceipt,
  withdrawReceipt,
} from "./capability-data.ts";
import {
  additionalCapabilities,
  type Declare,
  declaredMembers,
} from "./legacy-capabilities.ts";
import { bindReportedReads } from "./reads.ts";
import { HostedRevisions, usageDetail } from "./hosted-reads.ts";
import { formRequest } from "./hosted-forms.ts";
import { hostedProviders } from "./hosted-providers.ts";
import { hostedCatalogs } from "./hosted-catalogs.ts";

export interface ContractHostOptions {
  adapter(report: ReportPort): Adapter;
  registration: Pick<Registration, "kind" | "check" | "reader">;
  environment: EnvironmentView | (() => EnvironmentView | undefined);
  settings: Settings;
  sink?: HarnessSink;
  publication: TranscriptIngress;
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
  return new OperationFailure(
    outcome === "unavailable" || outcome === "rejected" ? outcome : "unknown",
    code,
    undefined,
    { reason: text },
  );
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
  return omitUndefined({
    ...contentSession(fact),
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
    correlation: input.messageID ?? crypto.randomUUID(),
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

function modelCatalog({ items, defaults }: SessionModelsResult): ModelCatalog {
  const providers = new Map<string, ModelCatalog["providers"][number]>();
  for (const fact of items) {
    const provider = fact.ref.provider ?? "";
    let group = providers.get(provider);
    if (!group) {
      group = { id: provider, name: fact.providerName ?? provider, models: [] };
      providers.set(provider, group);
    }
    const status: string | undefined = fact.status;
    group.models.push({
      id: fact.ref.model,
      name: fact.name ?? fact.ref.model,
      status: status === "alpha" || status === "beta" || status === "deprecated"
        ? status
        : "active",
      variants: [],
      free: null,
    });
  }
  const model = defaults?.find(function genericDefault(item) {
    return item.purpose === undefined;
  })?.model;
  return {
    providers: [...providers.values()],
    defaultState: model ? "applied" : "unknown",
    ...(model
      ? { default: { provider: model.provider ?? "", model: model.model } }
      : {}),
  };
}

function bindLiveDelivery(
  publication: TranscriptIngress,
  sink: HarnessSink,
): void {
  publication.bind(sink.content);
}

function sessionAgent(item: ProviderModelsResult["agents"]["items"][number]) {
  return omitUndefined({
    id: item.id,
    name: item.name ?? item.id,
    description: item.description,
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

/** Present one contract instance to the current harness consumer. */
export function hostContractAdapter(
  options: ContractHostOptions,
): Harness & {
  placeChanged(): Promise<void>;
  activeSessions?(signal: AbortSignal): Promise<number>;
} {
  const { environment, settings, registration, publication, bridgeDeps } =
    options;
  let generation = crypto.randomUUID(), epoch = 0, runtimeVersion = "unknown";
  let life = new AbortController();
  let bridge: ReportBridge | undefined;
  let bridgeSink: HarnessSink | undefined;
  let started = false;
  let reader: ReaderGenerations | undefined;
  let sink = options.sink;
  let placed: EnvironmentView | undefined;
  let synchronizing = Promise.resolve();
  let declaration: ReadonlySet<string> | undefined;
  let cached:
    | { key: string; capabilities: Harness["capabilities"] }
    | undefined;
  const requestPulls = new Map<string, Promise<void>>();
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

  const report: ReportPort = {
    open(value) {
      return bridge?.open(value) ?? { stream: "inactive" };
    },
    close(value) {
      bridge?.close(value);
    },
    status(value) {
      if (!bridge) return;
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
      bridge.status(value);
      if (value.readerSetupChanged) replaceReader();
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
      bridge?.sessions(value);
    },
    transcript(value) {
      bridge?.transcript(value);
    },
    requests(value) {
      bridge?.requests(value);
    },
    requestsAtLocation(value) {
      bridge?.requestsAtLocation?.(value);
    },
    projects(value) {
      bridge?.projects(value);
    },
  };
  const adapter = options.adapter(report);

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
    const active = reader;
    if (!active) return await fallback();
    try {
      const result = await active.read({ member, input }, context.signal);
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
    requestPulls.clear();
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
  const nativeHolds = new Map<
    string,
    { status: "holding" | "held" | "releasing"; seq: number }
  >();
  let liveHoldSeq = 0;

  function desiredLiveDemand(id: string): boolean {
    return directHolds.has(id) || childHolds.has(id);
  }

  function reconcileLiveDemand(id: string): void {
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
          if (!desiredLiveDemand(id)) reconcileLiveDemand(id);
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
        if (desiredLiveDemand(id)) reconcileLiveDemand(id);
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

  function changeLiveDemand(id: string, held: boolean, owner: Set<string>) {
    if (held) owner.add(id);
    else owner.delete(id);
    reconcileLiveDemand(id);
  }

  function borrowPage(id: string) {
    const lifetime = captures.get(id) ?? { count: 0, retire: false };
    captures.set(id, lifetime);
    lifetime.count++;
    return function releasePage() {
      if (--lifetime.count !== 0 || captures.get(id) !== lifetime) return;
      captures.delete(id);
      if (lifetime.retire) publication.resetClock(id);
    };
  }

  function changePageDemand(id: string, count: number) {
    if (!count) bridge?.releaseViewer(id as SessionID);
    const lifetime = captures.get(id);
    if (lifetime) lifetime.retire = count === 0;
    else if (!count) publication.resetClock(id);
  }

  function publishPageColors(page: MessagePage) {
    const catalog = adapter.capabilities?.["catalogs.session"]?.agents;
    if (
      !catalog || !isDeclared("catalogs.session.agents") ||
      !page.items.some(function hasAgent(message) {
        return "agent" in message && !!message.agent;
      })
    ) return;
    const owner = epoch, signal = life.signal, id = page.sessionID;
    void contractResult(catalog({ id: id as SessionID }, call(signal))).then(
      function colorsReady({ items }) {
        if (owner !== epoch || signal.aborted || !publication.subscribed(id)) {
          return;
        }
        const colors = pageAgentColors(page.items, items);
        if (Object.keys(colors).length) {
          publication.publish(id, { op: "agent.colors", colors });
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
    );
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
      if (!bridge || bridgeSink !== bound) {
        bridgeSink = bound;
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
          formsChanged: function formsChanged() {
            if (!life.signal.aborted) notify(formListeners, "forms");
          },
          readProjects: adapter.capabilities?.["projects.native"]?.list &&
            function readProjects(signal) {
              return contractResult(
                adapter.capabilities!["projects.native"]!.list!(
                  {},
                  call(signal),
                ),
              );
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
      await contractResult(adapter.start(input, call()));
      started = true;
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
        for (const id of bound.retainedSessions ?? []) directHolds.add(id);
        const ids = [...new Set([...directHolds, ...childHolds])].filter(
          function notHeld(id) {
            const status = nativeHolds.get(id)?.status;
            return status !== "held" && status !== "holding";
          },
        );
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
                if (!desiredLiveDemand(id)) reconcileLiveDemand(id);
              }
            }
          }
        }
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
      sink = target;
      if (target) bindLiveDelivery(publication, target);
      return placeChanged();
    },
    async stop() {
      sink = undefined;
      life.abort();
      await synchronizing;
      await detach();
    },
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
      const result = await contractResult(
        adapter.sessions.identities(
          { ids: ids as readonly SessionID[] },
          call(signal),
        ),
      );
      return result.items.map(function identity(fact) {
        return omitUndefined({
          id: fact.id,
          directory: fact.workspace?.kind === "directory"
            ? fact.workspace.path ?? ""
            : "",
          parentID: fact.parentID,
        });
      });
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
      const result = await contractResult(adapter.sessions.list(
        omitUndefined({
          workspace: { kind: "directory", path: directory },
          parentID: parentID == null ? undefined : parentID as SessionID,
          query,
          cursor: before,
          limit,
        }),
        call(signal),
      ));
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
        generation: admitted,
      };
    },
    async listChildren(id, signal) {
      const { items } = await contractResult(
        adapter.sessions.children({ id: id as SessionID }, call(signal)),
      );
      return items.map(contentSession);
    },
    listMessages(id, opts, signal) {
      return readTranscriptPage(
        publication.replay,
        id,
        signal,
        async function readPage() {
          const releasePage = borrowPage(id);
          try {
            const session = await core.getSession(id, signal);
            const version = publication.replay.version(id);
            const capture = publication.replay.capture(id);
            try {
              const hasSnapshot = bridge?.hasTranscriptSnapshot(
                id as SessionID,
              );
              const { items, older } = await contractResult(
                adapter.messages.list(
                  omitUndefined({
                    id: id as SessionID,
                    before: opts.before,
                  }),
                  call(signal),
                ),
              );
              signal?.throwIfAborted();
              if (
                compareTranscriptVersion(
                  version,
                  publication.replay.version(id),
                ) !== 0
              ) {
                throw new HarnessError(
                  "capture-stale",
                  "Transcript capture was replaced",
                );
              }
              if (hasSnapshot) publication.checkpoint(id);
              const sealed = capture.seal();
              const recovering =
                bridge?.recovery(id as SessionID, opts.retryRecovery) ?? [];
              const messages = items.map(function message(fact) {
                return hasSnapshot && bridge
                  ? publication.overlay(
                    bridge.projectHeldPageMessage(id as SessionID, fact),
                  )
                  : messageFactToMessage(id as SessionID, fact);
              });
              const catchup = publication.pageCatchup(
                sealed.events,
                recovering,
              );
              const questions = new PageQuestionCut(
                items,
                function reported(body) {
                  return bridge?.messageQuestions(body);
                },
              );
              const cut = hasSnapshot
                ? foldCoveredCatchup(messages, catchup, questions)
                : { items: messages, prompt: pagePrompt(messages) };
              const page = omitUndefined(buildMessagePage({
                session,
                ...cut,
                older,
                from: capture.from,
                clock: sealed.clock,
                version,
                catchup,
                recovering,
                questionTurns: questions.turns(cut.items),
                turns: pageTurnBoundaries(cut.items),
              }));
              bridge?.attachHelpers(page);
              opts.publish?.(page);
              publishPageColors(page);
              const entry = sink?.index?.snapshotEntry(id);
              return enrichPageTurns(page, entry?.digest.turns ?? {});
            } finally {
              capture.release();
            }
          } finally {
            releasePage();
          }
        },
      );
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
        const session = await core.getSession(id, owned);
        owned.throwIfAborted();
        const result: MessagesSnapshotResult = scope?.validate
          ? { items: [] }
          : await contractResult(port.snapshot!(
            omitUndefined({
              id: id as SessionID,
              before,
              scope: scope &&
                { messageIDs: scope.messageIDs, bodyOnly: scope.bodyOnly },
            }),
            call(owned),
          ));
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
          compareTranscriptVersion(version, replay.version(id)) !== 0 || changed
        ) {
          throw new HarnessError(
            "capture-stale",
            "Transcript capture was replaced",
          );
        }
        const clock = { epoch: start, seq: latest.seq };
        const items = result.items.map(function message(fact) {
          return messageFactToMessage(id as SessionID, fact);
        });
        const bare = scope?.validate || scope?.bodyOnly;
        const page: MessagePage = omitUndefined({
          ...buildMessagePage({
            session,
            items,
            older: result.older,
            from: { epoch: start, seq: initial.seq },
            clock,
            version,
            catchup: [],
            prompt: bare ? undefined : pagePrompt(items),
            turns: bare ? undefined : pageTurnBoundaries(items),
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
        _directory: string,
        idempotencyKey: string,
        signal: AbortSignal,
      ) {
        const { session } = await contractResult(
          create!.find!({ idempotencyKey }, call(signal)),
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
    const providers = providerPorts &&
      hostedProviders(providerPorts, declared, {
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
        call,
        read,
        result: contractResult,
        session: sessionWithRevert,
        now: bridgeDeps.now,
      }),
      ...(prompt?.send && prompt.abort && declared("prompt.send") &&
        declared("prompt.abort") && {
        ...(delivery && declared("prompt.delivery") &&
          { promptDelivery: true as const }),
        prompt: {
          ...(delivery && declared("prompt.delivery") &&
            { delivery: promptDelivery(delivery) }),
          async prompt(input, operation) {
            return promptResult(
              await contractResult(
                prompt.send!(promptInput(input), call(undefined, operation)),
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
            const { requestID, optionId, message: note } = input;
            await contractResult(
              permissions.reply!(
                omitUndefined({ requestID, optionId, note }),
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
      ...(catalog?.agents && declared("catalogs.session.agents") && {
        agents: {
          async listAgents(id, _primary, signal) {
            const { items } = await contractResult(
              catalog.agents!({ id: id as SessionID }, call(signal)),
            );
            return items.map(sessionAgent);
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
