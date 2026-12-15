// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Call,
  EnvironmentView,
  PromptBlocked as ContractBlocked,
  PromptPartInput,
  PromptReceipt as ContractReceipt,
  PromptSendInput,
  Registration,
  ReportPort,
  SessionFact,
  SessionID,
  SessionModelsResult,
  Settings,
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
  type ModelCatalog,
  type OperationContext,
  OperationFailure,
  type PromptBlocked,
  type PromptInput,
  type PromptPart,
  type PromptReceipt,
} from "@otk/protocol";
import {
  createReportBridge,
  messageFactToMessage,
  type ReportBridge,
  type ReportBridgeOptions,
  requestFactToOp,
  sessionFactToMetadata,
} from "./bridge.ts";
import { encodeContractCheckpoint } from "./checkpoint.ts";
import { buildMessagePage } from "./message-page.ts";

export interface ContractHostOptions {
  adapter(report: ReportPort): Adapter;
  registration: Pick<Registration, "kind" | "check">;
  environment: EnvironmentView | (() => EnvironmentView | undefined);
  settings: Settings;
  sink?: HarnessSink;
  publication: TranscriptIngress;
  bridgeDeps: Pick<ReportBridgeOptions, "now" | "diagnostic">;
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

/** G11: an unknown optional field is absent from converted data. */
function omitUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map(omitUndefined) as T;
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  const fields: [string, unknown][] = [];
  for (const [key, field] of Object.entries(value)) {
    if (field !== undefined) fields.push([key, omitUndefined(field)]);
  }
  return Object.fromEntries(fields) as T;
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

function promptPart(part: PromptPart): PromptPartInput {
  if (part.kind === "file" && part.source === "history") {
    return { ...part, message: part.messageID, part: part.partID };
  }
  return part;
}

function promptInput(input: PromptInput): PromptSendInput {
  return omitUndefined({
    id: input.sessionID as SessionID,
    correlation: input.messageID ?? crypto.randomUUID(),
    parts: input.parts.map(promptPart),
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

/** Present one contract instance to the current harness consumer. */
export function hostContractAdapter(
  options: ContractHostOptions,
): Harness & { placeChanged(): Promise<void> } {
  const { environment, settings, registration, publication, bridgeDeps } =
    options;
  let generation = crypto.randomUUID(), epoch = 0, runtimeVersion = "unknown";
  let life = new AbortController();
  let bridge: ReportBridge | undefined;
  let started = false;
  let sink = options.sink;
  let placed: EnvironmentView | undefined;
  let synchronizing = Promise.resolve();
  const report: ReportPort = {
    open(value) {
      return bridge?.open(value) ?? { stream: "inactive" };
    },
    close(value) {
      bridge?.close(value);
    },
    status(value) {
      if (!bridge) return;
      if (value.runtimeVersion !== undefined) {
        runtimeVersion = value.runtimeVersion;
      }
      bridge.status(value);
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
    projects(value) {
      bridge?.projects(value);
    },
  };
  const adapter = options.adapter(report);

  function call(signal = life.signal, operation?: OperationContext): Call {
    return hostedCall(signal, operation, bridgeDeps.diagnostic);
  }

  async function detach() {
    life.abort();
    try {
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
      placed = undefined;
      epoch++;
    }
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
      generation = crypto.randomUUID();
      epoch++;
      bridge ??= createReportBridge({
        ...bridgeDeps,
        sink: bound,
        publication,
        startGeneration: function startGeneration() {
          return epoch;
        },
      });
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
      await adapter.capabilities?.["sessions.live"]?.hold?.({
        ids: (bound.retainedSessions ?? []) as readonly SessionID[],
      }, call());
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
      const live = adapter.capabilities?.["sessions.live"];
      const request = { ids: [id as SessionID] };
      const result = count > 0
        ? live?.hold?.(request, call())
        : live?.release?.(request, call());
      void result?.catch(function subscriptionFailed(error) {
        bridgeDeps.diagnostic({ report: "subscriptions", error });
      });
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
      return contentSession(result.session);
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
          const session = await core.getSession(id, signal);
          const version = publication.replay.version(id);
          const capture = publication.replay.capture(id);
          try {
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
            const sealed = capture.seal();
            const recovering: Parameters<typeof publication.pageCatchup>[1] =
              [];
            const page = omitUndefined(buildMessagePage({
              session,
              items: items.map(function message(fact) {
                return messageFactToMessage(id as SessionID, fact);
              }),
              older,
              from: capture.from,
              clock: sealed.clock,
              version,
              catchup: publication.pageCatchup(sealed.events, recovering),
              recovering,
            }));
            opts.publish?.(page);
            return page;
          } finally {
            capture.release();
          }
        },
      );
    },
    async createSession({ directory, title, parentID }, operation) {
      const create = adapter.capabilities?.["sessions.create"];
      if (!create?.create) {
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
          idempotencyKey: key
            ? JSON.stringify([key.clientID, key.key])
            : crypto.randomUUID(),
        }),
        call(undefined, operation),
      ));
      return contentSession(result.session);
    },
  };

  return {
    core,
    placeChanged,
    get capabilities(): Harness["capabilities"] {
      const { prompt, permissions, "catalogs.session": catalog } =
        adapter.capabilities ?? {};
      return {
        ...(prompt?.send && {
          prompt: {
            async prompt(input, operation) {
              return promptResult(
                await contractResult(
                  prompt.send!(promptInput(input), call(undefined, operation)),
                ),
              );
            },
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
        ...(permissions?.list && permissions.reply && {
          permissions: {
            async listPermissions(id, signal) {
              const session = id as SessionID;
              const active = bridge,
                token = active?.markRequests({ session }).token;
              const { items } = await contractResult(
                permissions.list!({ id: session }, call(signal)),
              );
              if (token) {
                active?.applyPulledRequests({
                  session,
                  items: [...items],
                  token,
                });
              }
              return items.flatMap(function permission(item) {
                const op = requestFactToOp(session, item, bridgeDeps.now());
                return op?.op === "permission.upsert"
                  ? [omitUndefined(op.request)]
                  : [];
              });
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
        ...(catalog?.models && {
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
        ...(catalog?.agents && {
          agents: {
            async listAgents(id, _primary, signal) {
              const { items } = await contractResult(
                catalog.agents!({ id: id as SessionID }, call(signal)),
              );
              return items.map(function agent(item) {
                return omitUndefined({
                  id: item.id,
                  name: item.name ?? item.id,
                  description: item.description,
                  model: item.model &&
                    {
                      provider: item.model.provider ?? "",
                      model: item.model.model,
                    },
                });
              });
            },
          },
        }),
      };
    },
  };
}
