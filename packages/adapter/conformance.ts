// SPDX-License-Identifier: LGPL-3.0-only
import type {
  AdapterInstance,
  AdapterRegistration,
  StartResult,
} from "./adapter.ts";
import { type AdapterCall, AdapterError, type ReadCall } from "./errors.ts";
import type { AdapterEvent, AdapterSink, EventEnvelope } from "./events.ts";
import type {
  MessageFact,
  PromptPart,
  RequestOffer,
  SessionCapabilities,
  TurnSendInput,
} from "./facts.ts";
import type {
  CorrelationID,
  OperationID,
  RequestID,
  SessionID,
  TurnID,
} from "./ids.ts";
import type { AdapterSettings } from "./open.ts";
import { undeclaredCapabilities } from "./capability-check.ts";
import {
  createHookDesk,
  hookApproval,
  hookEnd,
  hookFailure,
  hookManifest,
  type HookStage,
} from "./conformance-hooks.ts";
import { createAdapterReducer, transcriptMessages } from "./reducer.ts";
import {
  createStartScope,
  type StartBinding,
  type StartScope,
} from "./scope.ts";

export type EvidenceState =
  | "Live proven"
  | "Replay proven"
  | "Conformance proven"
  | "Unsupported"
  | "Unverified"
  | "Failed";

type Proof = Extract<EvidenceState, `${string} proven`>;
type Skip = Extract<EvidenceState, "Unsupported" | "Unverified">;
const scenarios = [
  "probe",
  "lifecycle",
  "admission-and-stream",
  "mid-turn-watch",
  "abort",
  "approval",
  "effect-fence",
  "runtime-restart",
  "instance-isolation",
  "pull-watermark",
  "backpressure",
  "hook-manifest",
  "hook-approval",
  "hook-failure",
  "hook-end",
] as const;
export type ConformanceScenario = typeof scenarios[number];

export interface ConformanceFixture {
  readonly registration: AdapterRegistration;
  readonly settings: AdapterSettings;
  /** Settings whose executable is absent; check() must report "missing". */
  readonly missingSettings?: AdapterSettings;
  /** Settings whose executable cannot be identified; check() must report "unknown". */
  readonly unknownSettings?: AdapterSettings;
  readonly secondSettings?: AdapterSettings;
  readonly expectedVersion?: string;
  /** Native fixture controls, separate from the adapter under test. */
  readonly prompt?: string;
  readonly secondPrompt?: string;
  readonly finalText?: string;
  readonly secondText?: string;
  readonly cutCoverage?: "complete" | "tail";
  readonly toolExitCode?: number;
  readonly replyChoice?: string;
  /** Allow a blocked native stream to finish. The adapter cannot call this. */
  release?(): void | Promise<void>;
  /** Lose confirmation of the next native admission through the transport. */
  armAdmissionFault?(): void | Promise<void>;
  /** Count writes observed at the native prompt boundary, including lost receipts. */
  promptWrites?(): number;
  /** Make the existing native runtime recycle, through its public lifecycle. */
  restart?(
    instance: AdapterInstance,
    sessionID: SessionID,
    call: AdapterCall,
  ): Promise<void>;
  /**
   * Runs `change` once the harness has answered the adapter's next native
   * session list, and hands that answer over only after `change` is done.
   */
  duringSessionList?(change: () => Promise<void>): void;
  /** Mark for a harness that cannot stream enough events for the default. */
  readonly highWaterMark?: number;
  /**
   * For "backpressure", where the first prompt streams more events than OTK
   * takes from an adapter that never waits, and each prompt then stays open:
   * settles once the harness has sent them all.
   * Leave it out when the harness cannot while its adapter reads nothing.
   */
  flooded?(): Promise<void>;
  /**
   * For the hook scenarios: a new prompt that makes the harness call one tool
   * which needs an approval. It is always the same call, except that one for
   * "human-only" needs a human to approve it.
   */
  gatedTool?(automation: RequestOffer["automation"]): string;
  /** How often the harness really ran that tool. */
  toolRuns?(): number | Promise<number>;
  /** How many approvals and denials of a request the harness got from OTK. */
  approvalReplies?(): number;
  /** Ends the pending native request of a session without the adapter. */
  endRequest?(sessionID: SessionID): Promise<void>;
  /** How many lasting permissions the harness has saved. */
  savedApprovals?(): number | Promise<number>;
  /** Interrupts the adapter's stream; settles once the adapter is back. */
  reconnect?(): Promise<void>;
  /** Makes the harness do what a hook is about that a turn does not cause. */
  triggerHook?(
    hook: string,
    session: {
      readonly instance: AdapterInstance;
      readonly sessionID: SessionID;
      call(): AdapterCall;
    },
  ): Promise<void>;
  /** Observe native handles/routes after each stop, before the start is revoked. */
  assertClean?(): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

export interface ConformanceDriver {
  readonly name: string;
  readonly proof: Proof;
  readonly deadlineMs?: number;
  open(
    scenario: ConformanceScenario,
    signal: AbortSignal,
  ): Promise<
    ConformanceFixture | { readonly state: Skip; readonly detail: string }
  >;
}

type Outcome = string | { readonly state: Skip; readonly detail: string };

export interface EvidenceRow {
  readonly scenario: ConformanceScenario | string;
  readonly state: EvidenceState;
  readonly detail: string;
}

export interface EvidenceReport {
  readonly driver: string;
  readonly rows: readonly EvidenceRow[];
}

type Observed<Type extends AdapterEvent["type"]> = Extract<
  AdapterEvent,
  { type: Type }
>;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function newCall(
  binding: StartBinding,
  signal: AbortSignal,
  beforeEffect = () => Promise.resolve(),
): AdapterCall {
  return {
    startToken: binding.startToken,
    operationID: crypto.randomUUID() as OperationID,
    signal,
    beforeEffect,
  };
}

function trace(signal: AbortSignal) {
  const events: EventEnvelope[] = [];
  const waiting = new Map<
    (entry: EventEnvelope) => void,
    (error: unknown) => void
  >();
  let stalled: PromiseWithResolvers<void> | undefined;
  function accept(entry: EventEnvelope) {
    events.push(entry);
    for (const notify of waiting.keys()) notify(entry);
  }
  function consume(entry: EventEnvelope): void | Promise<void> {
    return stalled ? stalled.promise.then(() => accept(entry)) : accept(entry);
  }
  /** Stops consuming events until resume(). */
  function stall() {
    stalled ??= Promise.withResolvers<void>();
  }
  function resume() {
    stalled?.resolve();
    stalled = undefined;
  }
  function event<Type extends AdapterEvent["type"]>(
    type: Type,
    predicate: (event: Observed<Type>, seq: number) => boolean = () => true,
  ): Promise<Observed<Type>> {
    function match(
      entry: EventEnvelope,
    ): entry is EventEnvelope & { event: Observed<Type> } {
      return entry.event.type === type &&
        predicate(entry.event as Observed<Type>, entry.seq);
    }
    const prior = events.find(match);
    if (prior) return Promise.resolve(prior.event);
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      function notify(entry: EventEnvelope) {
        try {
          if (!match(entry)) return;
          waiting.delete(notify);
          resolve(entry.event);
        } catch (error) {
          waiting.delete(notify);
          reject(error);
        }
      }
      waiting.set(notify, reject);
    });
  }
  function dispose() {
    for (const reject of waiting.values()) {
      reject(signal.reason ?? new Error("Trace closed"));
    }
    waiting.clear();
    resume();
  }
  return { events, consume, event, stall, resume, dispose };
}

/** Measures how many events the adapter leaves unconsumed. */
function gauge(sink: AdapterSink, consumed: () => number, signal: AbortSignal) {
  let peak = 0;
  let asked = Promise.withResolvers<void>();
  const observed: AdapterSink = {
    get startToken() {
      return sink.startToken;
    },
    get seq() {
      return sink.seq;
    },
    emit(event) {
      const receipt = sink.emit(event);
      peak = Math.max(peak, sink.seq - consumed());
      if (receipt.ready) asked.resolve();
      return receipt;
    },
  };
  return {
    sink: observed,
    get peak() {
      return peak;
    },
    reset() {
      peak = 0;
      asked = Promise.withResolvers<void>();
    },
    /** Settles once OTK has asked the adapter to wait since the last reset. */
    async asked() {
      const { promise, reject } = Promise.withResolvers<never>();
      const cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        await Promise.race([asked.promise, promise]);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
  };
}

async function usingCleanup<T>(
  run: () => Promise<T>,
  cleanup: () => unknown | Promise<unknown>,
): Promise<T> {
  return await Promise.resolve().then(run).then(
    async (value) => {
      await cleanup();
      return value;
    },
    async (error) => {
      await Promise.resolve().then(cleanup).catch(() => {});
      throw error;
    },
  );
}

async function reject(
  action: () => unknown | Promise<unknown>,
): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected rejection");
}

function requireEffect(
  error: unknown,
  effect: AdapterError["effect"],
  category?: string,
) {
  assert(
    error instanceof AdapterError && error.effect === effect &&
      (!category || error.category === category),
    `Expected ${category ?? "an adapter error"} with effect ${effect}; got ${
      String(error)
    }`,
  );
}

async function checkProbe(
  fixture: ConformanceFixture,
  signal: AbortSignal,
): Promise<Outcome> {
  const { check } = fixture.registration;
  assert(check, "Missing check()");
  const present = await check(fixture.settings, signal);
  assert(
    present.status === "present",
    `Expected present, got ${present.status}: ${present.reason ?? ""}`,
  );
  if (fixture.expectedVersion) {
    assert(
      present.runtimeVersion === fixture.expectedVersion,
      `Unexpected version ${present.runtimeVersion}`,
    );
  }
  const observed = [
    `present${present.runtimeVersion ? ` (${present.runtimeVersion})` : ""}`,
  ];
  const unverified: string[] = [];
  const cases = [
    ["missing", fixture.missingSettings, "Missing executable"],
    ["unknown", fixture.unknownSettings, "Unidentified executable"],
  ] as const;
  for (const [status, settings, label] of cases) {
    if (!settings) {
      unverified.push(status);
      continue;
    }
    const health = await check(settings, signal);
    assert(
      health.status === status,
      `${label} was not distinguished: got ${health.status}`,
    );
    observed.push(status);
  }
  const detail = `Observed ${observed.join(", ")}.`;
  if (!unverified.length) return detail;
  return {
    state: "Unverified",
    detail: `${detail} Not supplied: ${unverified.join(", ")}.`,
  };
}

async function openInstance(
  fixture: ConformanceFixture,
  deadline: AbortSignal,
  second = false,
) {
  const desk = createHookDesk();
  const scope: StartScope = createStartScope(
    (entry) => observed.consume(entry),
    { highWaterMark: fixture.highWaterMark, hooks: desk.host },
  );
  const load = gauge(scope.sink, () => observed.events.length, deadline);
  const instance = fixture.registration.create({
    instanceID: crypto.randomUUID(),
    settings: second
      ? fixture.secondSettings ?? fixture.settings
      : fixture.settings,
    ...scope.channels,
    sink: load.sink,
  });
  const binding = scope.begin();
  const signal = AbortSignal.any([binding.signal, deadline]);
  const observed = trace(signal);
  function abort() {
    observed.dispose();
    binding.revoke();
  }
  deadline.addEventListener("abort", abort, { once: true });
  const startCall = newCall(binding, signal);
  let result: StartResult;
  try {
    deadline.throwIfAborted();
    result = await instance.start(startCall);
  } catch (error) {
    deadline.removeEventListener("abort", abort);
    observed.dispose();
    binding.revoke();
    throw error;
  }
  const stopCall: ReadCall = {
    startToken: binding.startToken,
    signal: deadline,
  };
  let closing: Promise<void> | undefined;
  function close(assertClean?: ConformanceFixture["assertClean"]) {
    return closing ??= usingCleanup(async () => {
      binding.beginStop();
      await instance.stop(stopCall);
      desk.requireSilence();
      await assertClean?.();
    }, () => {
      deadline.removeEventListener("abort", abort);
      observed.dispose();
      binding.revoke();
    });
  }
  return {
    scope,
    binding,
    deadline,
    observed,
    load,
    desk,
    instance,
    result,
    startCall,
    stopCall,
    call: (fence?: AdapterCall["beforeEffect"]) =>
      newCall(binding, signal, fence),
    close,
  };
}

type Started = Awaited<ReturnType<typeof openInstance>>;

async function lifecycle(started: Started, fixture: ConformanceFixture) {
  const { observed, scope, instance, startCall, stopCall } = started;
  await observed.event("status", (event) => event.state === "connected");
  assert(
    started.result.capabilities &&
      typeof started.result.capabilities === "object",
    "Start reported no capabilities",
  );
  const undeclared = undeclaredCapabilities(
    instance,
    started.result.capabilities,
  );
  assert(
    !undeclared.length,
    `Start reported missing methods: ${undeclared.join(", ")}`,
  );
  const wrongToken = { ...started.call(), startToken: crypto.randomUUID() };
  requireEffect(
    await reject(() => instance.sessions.list(undefined, wrongToken)),
    "none",
    "aborted",
  );
  await reject(() => instance.start(startCall));
  await create(started);
  await started.close(fixture.assertClean);
  requireEffect(
    await reject(() =>
      instance.sessions.list(undefined, {
        ...started.call(),
        signal: new AbortController().signal,
      })
    ),
    "none",
    "aborted",
  );
  const count = observed.events.length;
  assert(
    scope.sink.emit({ type: "status", state: "connected" }).seq === -1,
    "Old sink was not revoked",
  );
  assert(
    observed.events.length === count,
    "Revoked sink published a late envelope",
  );
  await instance.stop(stopCall);
  await restartAfterStop(started, fixture);
  return "Connected with honest capabilities, rejected a second start, stopped idempotently, dropped late events, released native handles, and started again on a fresh sequence.";
}

/** A stopped instance starts again on the same sink facade with a new token. */
async function restartAfterStop(
  started: Started,
  fixture: ConformanceFixture,
) {
  const { scope, instance, deadline } = started;
  const binding = scope.begin();
  const signal = AbortSignal.any([binding.signal, deadline]);
  const before = started.observed.events.length;
  const stopCall = { startToken: binding.startToken, signal: deadline };
  try {
    await instance.start(newCall(binding, signal));
    const fresh = started.observed.events.slice(before);
    assert(
      fresh.length > 0 &&
        fresh.every((entry, index) =>
          entry.startToken === binding.startToken && entry.seq === index + 1
        ),
      "Restarted sink did not begin a fresh sequence",
    );
    requireEffect(
      await reject(() =>
        instance.sessions.list(undefined, {
          startToken: started.binding.startToken,
          signal,
        })
      ),
      "none",
      "aborted",
    );
    await instance.sessions.list(undefined, newCall(binding, signal));
    binding.beginStop();
    await instance.stop(stopCall);
    await fixture.assertClean?.();
  } finally {
    binding.revoke();
    await instance.stop(stopCall).catch(() => {});
  }
}

/** What a scenario proves, the start must also have reported. */
function requireReported(
  started: Started,
  ...flags: readonly (keyof SessionCapabilities)[]
) {
  const unreported = flags.filter((flag) =>
    started.result.capabilities[flag] !== true
  );
  assert(
    !unreported.length,
    `Start did not report ${unreported.join(", ")}`,
  );
}

async function create(started: Started): Promise<SessionID> {
  requireReported(started, "createSession");
  const sessions = started.instance.sessions;
  assert(sessions.create, "Missing sessions.create()");
  const { session } = await sessions.create({}, started.call());
  assert(
    (await sessions.get(session.id, started.call())).session?.id === session.id,
    "Created session is not readable",
  );
  assert(
    (await sessions.list(undefined, started.call())).items.some((item) =>
      item.id === session.id
    ),
    "Created session is not listed",
  );
  return session.id;
}

async function watch(started: Started, id: SessionID) {
  requireReported(started, "watchTranscript");
  const transcripts = started.instance.transcripts;
  assert(transcripts, "Missing transcripts.watch()");
  const { watchID } = await transcripts.watch(id, started.call());
  await started.observed.event(
    "transcript.reset",
    (event) => event.sessionID === id && event.watchID === watchID,
  );
  return watchID;
}

function prompt(sessionID: SessionID, text = "Say hello."): TurnSendInput {
  return {
    sessionID,
    parts: [{ kind: "text", text }],
    correlation: crypto.randomUUID() as CorrelationID,
  };
}

/** Whether one user message holds exactly the text the prompt sent. */
function hasPrompt(
  messages: readonly MessageFact[],
  input: TurnSendInput,
): boolean {
  const joined = (parts: readonly { kind: string; text?: string }[]) =>
    parts.map((part) => part.kind === "text" ? part.text : "").join("");
  return messages.some((message) =>
    message.role === "user" && joined(message.parts) === joined(input.parts)
  );
}

function requireTurns(started: Started) {
  requireReported(started, "send");
  const turns = started.instance.turns;
  assert(turns, "Missing turns.send()");
  return turns;
}

/** Input the adapter cannot carry is refused whole, before any effect. */
async function refuseUnsupported(
  started: Started,
  fixture: ConformanceFixture,
  id: SessionID,
) {
  const input = prompt(id, fixture.prompt);
  const kind = "conformance-unsupported";
  const cases = [
    ["part kind", {
      ...input,
      parts: [...input.parts, { kind } as unknown as PromptPart],
    }],
    ["delivery mode", { ...input, delivery: kind }],
  ] as const;
  const turns = requireTurns(started);
  const writes = fixture.promptWrites?.();
  for (const [label, unsupported] of cases) {
    let fences = 0;
    const outcome = await turns.send(
      unsupported,
      started.call(() => {
        fences++;
        return Promise.reject(new Error("Unsupported input crossed the fence"));
      }),
    ).catch((error: unknown) => error);
    assert(
      outcome instanceof AdapterError && fences === 0 &&
        outcome.category === "unsupported" && outcome.effect === "none" &&
        fixture.promptWrites?.() === writes,
      `Unsupported ${label} was not refused before any effect`,
    );
  }
}

function assistantText(messages: readonly MessageFact[]): string {
  return messages.filter((message) => message.role === "assistant")
    .flatMap((message) => message.parts)
    .map((part) => part.kind === "text" ? part.text : "")
    .join("");
}

function inspectTranscript(
  started: Started,
  id: SessionID,
  through = Infinity,
) {
  const reducer = createAdapterReducer(started.binding.startToken);
  const transcript = started.observed.events.filter(({ seq }) => seq <= through)
    .reduce(
      reducer.reduce,
      reducer.initial,
    ).transcripts.get(id);
  assert(
    transcript && !transcript.needsRewatch,
    "Live transcript has a gap or inconsistent revision",
  );
  return transcript;
}

function normalizedJSON(value: unknown): string {
  return JSON.stringify(value, (_key, field) => {
    if (!field || typeof field !== "object" || Array.isArray(field)) {
      return field;
    }
    return Object.fromEntries(
      Object.entries(field).sort(([a], [b]) => a.localeCompare(b)),
    );
  });
}

function normalizedMessages(messages: readonly MessageFact[]) {
  return messages.map(({ id, role, turnID, executedOptions, parts }) => ({
    id,
    role,
    turnID,
    executedOptions,
    parts,
  }));
}

async function compareTranscript(
  started: Started,
  id: SessionID,
  expected?: string,
) {
  const live = transcriptMessages(inspectTranscript(started, id));
  const cold = (await started.instance.sessions.messages(
    { sessionID: id },
    started.call(),
  )).items;
  const liveText = assistantText(live);
  assert(liveText.length > 0, "Live transcript has no assistant text");
  assert(
    liveText === assistantText(cold),
    "Live and cold assistant text differ",
  );
  if (expected !== undefined) {
    assert(liveText === expected, "Assistant text differs from the fixture");
  }
  assert(
    normalizedJSON(normalizedMessages(live)) ===
      normalizedJSON(normalizedMessages(cold)),
    `Live and cold normalized messages differ: live=${
      normalizedJSON(normalizedMessages(live))
    }; cold=${normalizedJSON(normalizedMessages(cold))}`,
  );
}

function eventSeq(started: Started, expected: AdapterEvent): number {
  const seq = started.observed.events.find(({ event }) => event === expected)
    ?.seq;
  assert(seq !== undefined, "Observed event has no envelope");
  return seq;
}

async function streamTurn(
  started: Started,
  fixture: ConformanceFixture,
  midTurn: boolean,
) {
  const id = await create(started);
  await watch(started, id);
  const turns = requireTurns(started);
  if (!midTurn) await refuseUnsupported(started, fixture, id);
  const { deliveryModes } = started.result.capabilities;
  const input: TurnSendInput = {
    ...prompt(id, fixture.prompt),
    ...(deliveryModes?.includes("send") ? { delivery: "send" } : {}),
  };
  const admission = await turns.send(input, started.call());
  assert(
    admission.correlation === input.correlation && admission.turnID,
    "Send did not return admission",
  );
  const first = await started.observed.event(
    "part.delta",
    (event) => event.sessionID === id && event.field === "text",
  );
  const began = await started.observed.event(
    "turn.started",
    (event) => event.sessionID === id && event.turn.id === admission.turnID,
  );
  assert(
    eventSeq(started, began) < eventSeq(started, first),
    "First delta preceded turn.started",
  );
  assert(
    !started.observed.events.some(({ event }) =>
      event.type === "turn.ended" && event.turnID === admission.turnID
    ),
    "Send did not resolve at admission",
  );
  let cut: { seq: number; prefix: string } | undefined;
  if (midTurn) {
    const transcripts = started.instance.transcripts;
    assert(transcripts, "Missing transcripts.unwatch()");
    const previous = inspectTranscript(started, id).watchID;
    await transcripts.unwatch(id, previous, started.call());
    const replacement = await watch(started, id);
    assert(replacement !== previous, "Second watch retained an old watch ID");
    const reset = await started.observed.event(
      "transcript.reset",
      (event) => event.sessionID === id && event.watchID === replacement,
    );
    assert(
      reset.consistency === "cut",
      "Replacement snapshot did not establish a cut",
    );
    assert(
      reset.coverage === (fixture.cutCoverage ?? "complete"),
      "Replacement snapshot coverage differs",
    );
    const seq = eventSeq(started, reset);
    const before = inspectTranscript(started, id, seq);
    const prefix = before.messages.get(first.messageID)?.parts.get(first.partID)
      ?.fact;
    assert(
      prefix?.kind === "text" && prefix.text.length > 0,
      "Reset did not include the streaming prefix",
    );
    if (fixture.finalText !== undefined) {
      assert(
        fixture.finalText.startsWith(prefix.text) &&
          prefix.text !== fixture.finalText,
        "Replacement snapshot has no proper prefix of the fixture response",
      );
    }
    cut = { seq, prefix: prefix.text };
  }
  await fixture.release?.();
  const final = await started.observed.event(
    "part.final",
    (event) => event.sessionID === id && event.partID === first.partID,
  );
  if (cut) {
    const finalSeq = eventSeq(started, final);
    const next = started.observed.events.find(({ event, seq }) =>
      seq > cut!.seq && seq < finalSeq && event.type === "part.delta" &&
      event.sessionID === id && event.partID === first.partID
    )?.event;
    assert(
      next?.type === "part.delta",
      "No post-reset continuation delta arrived before finalization",
    );
    assert(
      next.offset === cut.prefix.length && next.baseRevision === 0 &&
        next.revision === 1,
      "Post-reset continuation has the wrong UTF-16 offset or revision",
    );
    const textBeforeFinal = assistantText(
      transcriptMessages(inspectTranscript(started, id, finalSeq - 1)),
    );
    assert(
      final.part.kind === "text" &&
        textBeforeFinal === (fixture.finalText ?? final.part.text),
      "Full streamed text was not visible before the final frame",
    );
  }
  const ended = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === admission.turnID,
  );
  assert(ended.outcome === "completed", `Turn ended as ${ended.outcome}`);
  await compareTranscript(started, id, fixture.finalText);
  assert(
    hasPrompt(transcriptMessages(inspectTranscript(started, id)), input),
    "The prompt is not in the transcript as it was sent",
  );
  if (
    fixture.finalText &&
    /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(fixture.finalText)
  ) {
    assert(
      started.observed.events.some(({ event }) =>
        event.type === "part.delta" && event.sessionID === id &&
        event.partID === first.partID && event.offset >= 2
      ),
      "Fixture did not exercise an append after a multi-unit prefix",
    );
  }
  return midTurn
    ? "Replaced a watch during streaming; final text and IDs matched cold history."
    : "Refused an unsupported part and delivery mode without effect; observed admission before completion, text deltas, part finalization, and a completed turn.";
}

async function abortTurn(started: Started, fixture: ConformanceFixture) {
  const id = await create(started);
  await watch(started, id);
  requireReported(started, "abort");
  const turns = requireTurns(started);
  assert(turns.abort, "Missing abort");
  const { turnID } = await turns.send(
    prompt(id, fixture.prompt),
    started.call(),
  );
  assert(turnID, "Missing turn ID");
  await started.observed.event("part.delta", (event) => event.sessionID === id);
  const clearing = await clearQueued(started, { sessionID: id, turnID });
  assert(
    clearing ??
      (await turns.abort({ sessionID: id, turnID }, started.call())).confirmed,
    "Abort was not confirmed",
  );
  const ended = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === turnID,
  );
  assert(
    ended.outcome === "interrupted",
    `Aborted turn ended as ${ended.outcome}`,
  );
  return `Aborted an open streaming turn, with confirmation and an interrupted outcome; clearing the queue was ${
    clearing === undefined ? "refused without effect" : "confirmed"
  }.`;
}

/**
 * Aborts and clears the queue: either that is confirmed by listing what
 * remains (nothing), or it is refused before any effect (undefined).
 */
async function clearQueued(
  started: Started,
  input: { readonly sessionID: SessionID; readonly turnID: TurnID },
): Promise<boolean | undefined> {
  let fences = 0;
  const outcome = await started.instance.turns!.abort!(
    { ...input, clearQueued: true },
    started.call(() => {
      fences++;
      return Promise.resolve();
    }),
  ).catch((error: unknown) => error);
  if (outcome instanceof AdapterError && outcome.category === "unsupported") {
    requireEffect(outcome, "none");
    assert(fences === 0, "Refused queue clearing crossed the fence");
    return;
  }
  if (outcome instanceof Error) throw outcome;
  const { confirmed, remainingQueued } = outcome as {
    readonly confirmed: boolean;
    readonly remainingQueued?: readonly string[];
  };
  assert(
    remainingQueued?.length === 0,
    "Abort did not say that no queued prompt remains",
  );
  return confirmed;
}

type Approval = Extract<
  Observed<"request.upsert">["request"],
  { kind: "approval" }
>;

/** A callback approval names its runtime, so a restart can expire exactly it. */
function requireCallbackApproval(
  request: Observed<"request.upsert">["request"],
): asserts request is Approval & { readonly runtimeID: string } {
  assert(request.kind === "approval", `Request is a ${request.kind}`);
  assert(request.title && request.action, "Approval does not say what it asks");
  assert(
    request.lifetime === "callback" && request.runtimeID,
    "Callback approval does not name its runtime",
  );
}

function project(started: Started) {
  const reducer = createAdapterReducer(started.binding.startToken);
  return started.observed.events.reduce(reducer.reduce, reducer.initial);
}

async function approve(started: Started, fixture: ConformanceFixture) {
  const id = await create(started);
  await watch(started, id);
  requireReported(started, "requests");
  const turns = requireTurns(started);
  const { requests } = started.instance;
  assert(requests, "Missing request listing or reply");
  const { turnID } = await turns.send(
    prompt(id, fixture.prompt),
    started.call(),
  );
  const { request } = await started.observed.event(
    "request.upsert",
    (event) => event.request.sessionID === id,
  );
  assert(
    (await requests.list(id, started.call())).items.some((item) =>
      item.id === request.id
    ),
    "Request missing from inventory",
  );
  requireCallbackApproval(request);
  const choiceID = fixture.replyChoice ?? request.choices[0]?.id;
  assert(choiceID, "Fixture approval has no choice");
  const input = {
    sessionID: id,
    requestID: request.id,
    response: { kind: "approval" as const, choiceID },
    idempotencyKey: crypto.randomUUID(),
  };
  assert(
    (await requests.reply(input, started.call())).status === "accepted",
    "Approval was not accepted",
  );
  await started.observed.event(
    "request.resolved",
    (event) => event.sessionID === id && event.requestID === request.id,
  );
  const projection = project(started);
  assert(
    !projection.requests.get(id)?.has(request.id) &&
      projection.resolvedRequests.get(id)?.get(request.id)?.request?.title ===
        request.title,
    "Answered approval is not visible as resolved",
  );
  for (const idempotencyKey of [input.idempotencyKey, crypto.randomUUID()]) {
    const { status } = await requests.reply(
      { ...input, idempotencyKey },
      started.call(),
    );
    assert(
      status === "already-resolved",
      `Repeated approval was reported as ${status}`,
    );
  }
  const gone = await reject(() =>
    requests.reply({
      ...input,
      requestID: crypto.randomUUID() as RequestID,
      idempotencyKey: crypto.randomUUID(),
    }, started.call())
  );
  requireEffect(gone, "none", "gone");
  if (fixture.toolExitCode !== undefined) {
    const status = fixture.toolExitCode ? "failed" : "completed";
    const event = await started.observed.event(
      "part.final",
      (event) =>
        event.sessionID === id && event.part.kind === "tool" &&
        (event.part.status === "failed" || event.part.status === "completed"),
    );
    assert(
      event.part.kind === "tool" && event.part.status === status &&
        (status === "completed" || Boolean(event.part.error)),
      "Tool exit status was mapped incorrectly",
    );
  }
  await fixture.release?.();
  const end = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === turnID,
  );
  assert(end.outcome === "completed", `Approval turn ended as ${end.outcome}`);
  await compareTranscript(started, id, fixture.finalText);
  return "Approval resolved, repeated replies were already resolved, a gone request had no effect, and the complete tool transcript matched cold history.";
}

async function effectFence(started: Started, fixture: ConformanceFixture) {
  const id = await create(started);
  const turns = requireTurns(started);
  assert(
    turns.lookup && fixture.armAdmissionFault &&
      fixture.promptWrites,
    "Missing delivery recovery or transport fault control",
  );
  const before = prompt(id, fixture.prompt);
  const writes = fixture.promptWrites();
  let fences = 0;
  const none = await reject(() =>
    turns.send(
      before,
      started.call(() => {
        fences++;
        return Promise.reject(new Error("Injected pre-effect failure"));
      }),
    )
  );
  requireEffect(none, "none");
  assert(fences === 1, "Pre-effect fence was not called exactly once");
  assert(
    fixture.promptWrites() === writes,
    "Pre-fence rejection wrote a native prompt",
  );
  const denied = await turns.lookup(id, before.correlation, started.call());
  assert(
    denied.status === "lost" && !denied.turnID && !denied.messageID,
    `Rejected prompt was reported as ${denied.status}`,
  );
  await fixture.armAdmissionFault();
  const after = prompt(id, fixture.prompt);
  const uncertain = await reject(() =>
    turns.send(
      after,
      started.call(() => {
        fences++;
        return Promise.resolve();
      }),
    )
  );
  requireEffect(uncertain, "uncertain");
  assert(
    fixture.promptWrites() === writes + 1,
    "Uncertain send did not write exactly one native prompt",
  );
  assert(
    Number(fences) === 2,
    "Post-effect failure did not follow exactly one fence",
  );
  const evidence = await turns.lookup(id, after.correlation, started.call());
  assert(
    evidence.turnID &&
      ["queued", "running", "completed"].includes(evidence.status),
    `Lookup did not recover delivery: ${evidence.status}`,
  );
  await fixture.release?.();
  const ended = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === evidence.turnID,
  );
  assert(
    ended.outcome === "completed",
    `Recovered turn ended as ${ended.outcome}`,
  );
  const status = started.observed.events.findLast(({ event }) =>
    event.type === "status"
  );
  if (
    status?.event.type === "status" && status.event.state === "reconnecting"
  ) {
    await started.observed.event(
      "status",
      (event, seq) => seq > status.seq && event.state === "connected",
    );
  }
  const history = await started.instance.sessions.messages(
    { sessionID: id },
    started.call(),
  );
  assert(
    history.items.filter((message) => message.role === "user").length === 1,
    "Recovered history did not contain exactly one user message",
  );
  const settled = await turns.lookup(id, after.correlation, started.call());
  assert(
    settled.status === "completed" && settled.turnID === evidence.turnID,
    `Completed prompt was reported as ${settled.status}`,
  );
  const duplicate = await turns.send(
    after,
    started.call(() =>
      Promise.reject(new Error("Duplicate send crossed the fence"))
    ),
  );
  assert(
    duplicate.turnID === evidence.turnID,
    "Retry returned a different admission",
  );
  assert(
    fixture.promptWrites() === writes + 1,
    "Same-correlation retry wrote another native prompt",
  );
  await replacementTurn(started, fixture, id);
  assert(
    fixture.promptWrites() === writes + 2,
    "Replacement did not write exactly one native prompt",
  );
  return "Rejected before writing, recovered exactly one uncertain prompt, settled it, and completed a new prompt on the same session.";
}

async function replacementTurn(
  started: Started,
  fixture: ConformanceFixture,
  id: SessionID,
) {
  await watch(started, id);
  const input = prompt(id, fixture.secondPrompt ?? "Replacement prompt");
  const admission = await requireTurns(started).send(input, started.call());
  assert(admission.turnID, "Replacement prompt has no turn ID");
  const began = await started.observed.event(
    "turn.started",
    (event) => event.sessionID === id && event.turn.id === admission.turnID,
  );
  const seq = eventSeq(started, began);
  await fixture.release?.();
  await started.observed.event(
    "part.delta",
    (event, received) =>
      event.sessionID === id && received > seq && event.field === "text",
  );
  const ended = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === admission.turnID,
  );
  assert(
    ended.outcome === "completed",
    `Replacement turn ended as ${ended.outcome}`,
  );
  const messages = (await started.instance.sessions.messages(
    { sessionID: id },
    started.call(),
  )).items;
  assert(
    hasPrompt(messages, input),
    "Replacement prompt is missing from cold history",
  );
  if (fixture.secondText) {
    assert(
      assistantText(messages).endsWith(fixture.secondText),
      "Replacement response is missing from cold history",
    );
  }
}

/**
 * How a callback of a restarted runtime ends: as the adapter resolved it while
 * the old runtime still ran, or else expired with that runtime.
 */
function callbackEnd(
  started: Started,
  requestID: RequestID,
  restartSeq: number,
): Observed<"request.resolved">["by"] {
  const earlier = started.observed.events.find(({ event, seq }) =>
    seq < restartSeq && event.type === "request.resolved" &&
    event.requestID === requestID
  )?.event;
  return earlier?.type === "request.resolved" ? earlier.by : "expired";
}

async function restartRuntime(started: Started, fixture: ConformanceFixture) {
  assert(fixture.restart, "Missing runtime restart control");
  const id = await create(started);
  const turns = requireTurns(started);
  const { requests } = started.instance;
  assert(requests, "Missing approval capability");
  await watch(started, id);
  const admission = await turns.send(
    prompt(id, fixture.prompt),
    started.call(),
  );
  const { request } = await started.observed.event(
    "request.upsert",
    (event) => event.request.sessionID === id,
  );
  requireCallbackApproval(request);
  const { task } = await started.observed.event(
    "task.upsert",
    (event) => event.task.sessionID === id && event.task.lifetime === "runtime",
  );
  assert(
    task.title && task.runtimeID === request.runtimeID,
    "Runtime task does not name its title and runtime",
  );
  await fixture.restart(started.instance, id, started.call());
  const restart = await started.observed.event(
    "runtime.restarted",
    (event) => event.previousRuntimeID === request.runtimeID,
  );
  const ended = await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === admission.turnID,
  );
  assert(
    ended.outcome === "interrupted",
    "Recycling did not interrupt the old turn",
  );
  await started.observed.event(
    "status",
    (event, seq) =>
      event.state === "connected" && seq > eventSeq(started, restart),
  );
  assert(
    restart.runtimeID !== request.runtimeID,
    "Runtime incarnation did not change",
  );
  assert(
    !(await requests.list(id, started.call())).items.some((item) =>
      item.id === request.id
    ),
    "Old callback survived recycling",
  );
  const late = await requests.reply({
    sessionID: id,
    requestID: request.id,
    response: { kind: "dismiss" },
    idempotencyKey: crypto.randomUUID(),
  }, started.call());
  const by = callbackEnd(started, request.id, eventSeq(started, restart));
  assert(
    late.status ===
      (by === "expired" || by === "lost" ? "expired" : "already-resolved"),
    `Late reply to a callback that ended as ${by} was reported as ${late.status}`,
  );
  const state = project(started);
  assert(
    state.tasks.get(id)?.get(task.id)?.status === "interrupted",
    "Old runtime task did not settle",
  );
  assert(
    !state.requests.get(id)?.has(request.id) &&
      state.resolvedRequests.get(id)?.get(request.id)?.by === by,
    `Old callback is not visible as ${by}`,
  );
  await replacementTurn(started, fixture, id);
  return `Recycling interrupted the old turn and its task, its callback stayed visible as ${by}, and it completed a new prompt in the same session.`;
}

async function isolate(
  started: Started,
  fixture: ConformanceFixture,
  deadline: AbortSignal,
) {
  const second = await openInstance(fixture, deadline, true);
  return await usingCleanup(async () => {
    const firstID = await create(started);
    const secondID = await create(second);
    assert(
      (await second.instance.sessions.get(firstID, second.call())).session ===
        null,
      "Second instance can read the first instance's session",
    );
    assert(
      fixture.finalText && fixture.secondText &&
        fixture.finalText !== fixture.secondText,
      "Isolation requires distinct native responses, even when local IDs coincide",
    );
    assert(
      started.binding.startToken !== second.binding.startToken,
      "Two starts share a token",
    );
    const firstBefore = started.observed.events.length;
    const secondBefore = second.observed.events.length;
    await Promise.all([watch(started, firstID), watch(second, secondID)]);
    const firstTurns = requireTurns(started);
    const secondTurns = requireTurns(second);
    const [first, last] = await Promise.all([
      firstTurns.send(prompt(firstID, fixture.prompt), started.call()),
      secondTurns.send(prompt(secondID, fixture.secondPrompt), second.call()),
    ]);
    await fixture.release?.();
    await Promise.all([
      started.observed.event(
        "turn.ended",
        (event) => event.sessionID === firstID && event.turnID === first.turnID,
      ),
      second.observed.event(
        "turn.ended",
        (event) => event.sessionID === secondID && event.turnID === last.turnID,
      ),
    ]);
    await Promise.all([
      compareTranscript(started, firstID, fixture.finalText),
      compareTranscript(second, secondID, fixture.secondText),
    ]);
    const crosses = (entry: EventEnvelope, foreign: SessionID) =>
      ("sessionID" in entry.event && entry.event.sessionID === foreign) ||
      ("session" in entry.event && entry.event.session.id === foreign) ||
      ("request" in entry.event && entry.event.request.sessionID === foreign) ||
      ("task" in entry.event && entry.event.task.sessionID === foreign);
    if (firstID !== secondID) {
      assert(
        !started.observed.events.slice(firstBefore).some((entry) =>
          crosses(entry, secondID)
        ),
        "First start saw second session",
      );
      assert(
        !second.observed.events.slice(secondBefore).some((entry) =>
          crosses(entry, firstID)
        ),
        "Second start saw first session",
      );
    }
    return "Two instances independently created, streamed, and read back their own sessions.";
  }, () => second.close());
}

type Pull = () => Promise<{ readonly asOf: number }>;

/** Every pull this instance has, by name. */
function pullsOf({ instance, call }: Started, sessionID: SessionID) {
  const { sessions, requests, options, tasks, tree, quota, mcp } = instance;
  const pulls: Record<string, Pull | undefined> = {
    "sessions.list": () => sessions.list(undefined, call()),
    "sessions.get": () => sessions.get(sessionID, call()),
    "sessions.messages": () => sessions.messages({ sessionID }, call()),
    "requests.list": requests && (() => requests.list(sessionID, call())),
    "options.list": options && (() => options.list(sessionID, call())),
    "tasks.list": tasks && (() => tasks.list(sessionID, call())),
    "tree.tree": tree && (() => tree.tree(sessionID, call())),
    "quota.list": quota && (() => quota.list(call())),
    "mcp.list": mcp && (() => mcp.list(sessionID, call())),
  };
  return Object.entries(pulls).filter((entry): entry is [string, Pull] =>
    entry[1] !== undefined
  );
}

/** A pull made now covers at least every event published before it. */
async function requireWatermarks(started: Started, id: SessionID) {
  const { sink } = started.scope;
  const pulls = pullsOf(started, id);
  for (const [name, pull] of pulls) {
    const before = sink.seq;
    const { asOf } = await pull();
    assert(
      Number.isSafeInteger(asOf) && asOf >= before && asOf <= sink.seq,
      `${name} was stamped ${asOf}, outside ${before} to ${sink.seq}`,
    );
  }
  return pulls.map(([name]) => name);
}

/** A session created while the list was read is newer than the list. */
async function listAcrossCreation(
  started: Started,
  duringSessionList: NonNullable<ConformanceFixture["duringSessionList"]>,
  id: SessionID,
) {
  const { sessions } = started.instance;
  const { session } = await sessions.get(id, started.call());
  const query = { workspace: session?.workspace };
  let created: SessionID | undefined;
  duringSessionList(async () => {
    created = (await sessions.create!(query, started.call())).session.id;
  });
  const list = await sessions.list(query, started.call());
  assert(created, "No session was created while the list was read");
  const upsert = await started.observed.event(
    "session.upsert",
    (event) => event.session.id === created,
  );
  const { startToken } = started.binding;
  const { applySessionsList } = createAdapterReducer(startToken);
  const state = applySessionsList(project(started), startToken, query, list);
  assert(
    list.asOf < eventSeq(started, upsert) && state.sessions.has(created),
    "sessions.list claims to cover a session created while it was read",
  );
}

async function pullWatermark(
  started: Started,
  fixture: ConformanceFixture,
): Promise<Outcome> {
  const id = await create(started);
  requireReported(started, "requests");
  const { requests } = started.instance;
  assert(requests, "Missing request listing or reply");
  if (!fixture.duringSessionList) {
    return {
      state: "Unverified",
      detail: "Not supplied: a change during a native session list.",
    };
  }
  await listAcrossCreation(started, fixture.duringSessionList, id);
  const { startToken } = started.binding;
  const { applyRequestInventory } = createAdapterReducer(startToken);
  const { turnID } = await requireTurns(started).send(
    prompt(id, fixture.prompt),
    started.call(),
  );
  const { request } = await started.observed.event(
    "request.upsert",
    (event) => event.request.sessionID === id,
  );
  requireCallbackApproval(request);
  const choiceID = fixture.replyChoice ?? request.choices[0]?.id;
  assert(choiceID, "Fixture approval has no choice");
  const early = await requests.list(id, started.call());
  assert(
    applyRequestInventory(project(started), startToken, id, early)
      .requests.get(id)?.has(request.id),
    "Pending request is missing after its inventory was applied",
  );
  await requests.reply({
    sessionID: id,
    requestID: request.id,
    idempotencyKey: crypto.randomUUID(),
    response: { kind: "approval", choiceID },
  }, started.call());
  await started.observed.event(
    "request.resolved",
    (event) => event.sessionID === id && event.requestID === request.id,
  );
  const current = await requests.list(id, started.call());
  for (const [label, inventory] of Object.entries({ early, current })) {
    const state = applyRequestInventory(
      project(started),
      startToken,
      id,
      inventory,
    );
    assert(
      !state.requests.get(id)?.has(request.id) &&
        state.resolvedRequests.get(id)?.has(request.id),
      `The ${label} request inventory brought back an answered request`,
    );
  }
  await fixture.release?.();
  await started.observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === turnID,
  );
  const names = await requireWatermarks(started, id);
  return `A session created during a list read outlived that list, a late inventory left an answered request resolved, and current stamps came with ${
    names.join(", ")
  }.`;
}

/** Sends a prompt whose events nobody consumes, until OTK asks to wait. */
async function flood(started: Started, id: SessionID, text?: string) {
  started.load.reset();
  started.observed.stall();
  const { turnID } = await requireTurns(started).send(
    prompt(id, text),
    started.call(),
  );
  await started.load.asked();
  requirePatience(started);
  return turnID;
}

/** Only what one native frame brings may still come after OTK asked to wait. */
function requirePatience({ binding, load, scope }: Started) {
  const burst = Math.min(32, scope.limits.high);
  assert(
    !binding.revoked && load.peak <= scope.limits.high + burst,
    `The adapter did not wait for ready: ${load.peak} events were unconsumed, ${scope.limits.high} is the mark`,
  );
}

/**
 * The adapter answers calls while it waits. Every answer gives one that does
 * not wait the time to publish more, so ask until an answer brings nothing.
 */
async function answerUnderLoad(started: Started, id: SessionID) {
  const { sessions, requests } = started.instance;
  const { load } = started;
  let before: number;
  do {
    before = load.peak;
    const failure = await Promise.all([
      sessions.list(undefined, started.call()),
      requests?.list(id, started.call()),
    ]).then(() => undefined, (error: unknown) => error);
    requirePatience(started);
    if (failure) throw failure;
  } while (load.peak > before);
}

async function backpressure(started: Started, fixture: ConformanceFixture) {
  const { observed, load, scope } = started;
  const id = await create(started);
  await watch(started, id);
  const turnID = await flood(started, id, fixture.prompt);
  await fixture.flooded?.();
  await answerUnderLoad(started, id);
  const { peak } = load;
  observed.resume();
  await fixture.release?.();
  const ended = await observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === turnID,
  );
  assert(ended.outcome === "completed", `Turn ended as ${ended.outcome}`);
  await compareTranscript(started, id, fixture.finalText);
  assert(
    observed.events.every(({ seq }, index) => seq === index + 1),
    "Events were lost or reordered on their way to the consumer",
  );
  const began = await observed.event(
    "turn.started",
    (event) => event.turn.id === turnID,
  );
  const published = eventSeq(started, ended) - eventSeq(started, began);
  assert(
    published > scope.limits.revoke,
    `Fixture published only ${published} events in the turn; an adapter that never waits needs ${scope.limits.revoke} to be noticed`,
  );
  const abortedID = await flood(started, id, fixture.secondPrompt);
  assert(
    (await requireTurns(started).abort!(
      { sessionID: id, turnID: abortedID },
      started.call(),
    )).confirmed,
    "Abort was not confirmed while events were unconsumed",
  );
  requirePatience(started);
  observed.resume();
  const aborted = await observed.event(
    "turn.ended",
    (event) => event.sessionID === id && event.turnID === abortedID,
  );
  assert(
    aborted.outcome === "interrupted",
    `Aborted turn ended as ${aborted.outcome}`,
  );
  await flood(started, id, fixture.secondPrompt);
  await started.close(fixture.assertClean);
  return `Held at ${peak} unconsumed events (mark ${scope.limits.high}) while lists, an abort and a stop were answered; ${published} events of one turn then arrived complete and in order.`;
}

function hookStage(started: Started, fixture: ConformanceFixture): HookStage {
  const { instance, result, binding, desk, observed, call } = started;
  return {
    instance,
    result,
    startToken: binding.startToken,
    fixture,
    desk,
    events: observed.events,
    event: observed.event,
    call,
    createSession: () => create(started),
    watch: (id) => watch(started, id),
    project: () => project(started),
    stop: () => started.close(fixture.assertClean),
  };
}

async function exercise(
  scenario: ConformanceScenario,
  fixture: ConformanceFixture,
  deadline: AbortSignal,
): Promise<Outcome> {
  if (scenario === "probe") return await checkProbe(fixture, deadline);
  const started = await openInstance(fixture, deadline);
  return await usingCleanup(async () => {
    switch (scenario) {
      case "lifecycle":
        return await lifecycle(started, fixture);
      case "admission-and-stream":
        return await streamTurn(started, fixture, false);
      case "mid-turn-watch":
        return await streamTurn(started, fixture, true);
      case "abort":
        return await abortTurn(started, fixture);
      case "approval":
        return await approve(started, fixture);
      case "effect-fence":
        return await effectFence(started, fixture);
      case "runtime-restart":
        return await restartRuntime(started, fixture);
      case "instance-isolation":
        return await isolate(started, fixture, deadline);
      case "pull-watermark":
        return await pullWatermark(started, fixture);
      case "backpressure":
        return await backpressure(started, fixture);
      case "hook-manifest":
        return await hookManifest(hookStage(started, fixture));
      case "hook-approval":
        return await hookApproval(hookStage(started, fixture));
      case "hook-failure":
        return await hookFailure(hookStage(started, fixture));
      case "hook-end":
        return await hookEnd(hookStage(started, fixture));
      default:
        throw new TypeError(`Unknown conformance scenario: ${scenario}`);
    }
  }, () => started.close(fixture.assertClean));
}

export async function runAdapterConformance(
  driver: ConformanceDriver,
): Promise<EvidenceReport> {
  const rows: EvidenceRow[] = [];
  for (const scenario of scenarios) {
    const deadline = new AbortController();
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const error = new Error(`Scenario deadline exceeded: ${scenario}`);
      deadline.abort(error);
      expired.reject(error);
    }, driver.deadlineMs ?? 10000);
    try {
      const work = (async (): Promise<EvidenceRow> => {
        const fixture = await driver.open(scenario, deadline.signal);
        if ("state" in fixture) return { scenario, ...fixture };
        return await usingCleanup(async () => {
          deadline.signal.throwIfAborted();
          const outcome = await exercise(scenario, fixture, deadline.signal);
          return typeof outcome === "string"
            ? { scenario, state: driver.proof, detail: outcome }
            : { scenario, ...outcome };
        }, () => fixture.dispose?.());
      })();
      rows.push(await Promise.race([work, expired.promise]));
    } catch (error) {
      rows.push({
        scenario,
        state: "Failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return { driver: driver.name, rows };
}

export function evidenceMarkdown(report: EvidenceReport): string {
  const escape = (cell: string) =>
    cell.replaceAll("|", "\\|").replaceAll(/\s+/g, " ").trim();
  return [
    `# ${escape(report.driver)}`,
    "",
    "Evidence states: Live proven, Replay proven, Conformance proven, Unsupported, Unverified, Failed.",
    "",
    "| # | Scenario | Evidence | Observation |",
    "|---|---|---|---|",
    ...report.rows.map(({ scenario, state, detail }, index) =>
      `| ${index + 1} | ${escape(scenario)} | ${state} | ${escape(detail)} |`
    ),
    "",
  ].join("\n");
}
