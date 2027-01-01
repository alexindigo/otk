// SPDX-License-Identifier: LGPL-3.0-only
// The hook scenarios of the conformance suite; not re-exported by mod.ts.
import type { AdapterInstance, StartResult } from "./adapter.ts";
import type { ConformanceFixture } from "./conformance.ts";
import { type AdapterCall, AdapterError } from "./errors.ts";
import type { AdapterEvent, EventEnvelope } from "./events.ts";
import type { RequestOffer } from "./facts.ts";
import type {
  AdapterHookHost,
  CoreHookName,
  HookDecision,
  HookInvocation,
  HookManifest,
  HookPolicy,
} from "./hooks.ts";
import type { CorrelationID, SessionID, TurnID } from "./ids.ts";
import type { AdapterProjection } from "./reducer.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const coreHooks = Object.keys(
  {
    "session.start": true,
    "session.end": true,
    "prompt.before": true,
    "tool.before": true,
    "tool.after": true,
    "approval.before": true,
    "subagent.start": true,
    "subagent.stop": true,
    "turn.stop": true,
    "context.compact": true,
    "model.before": true,
  } satisfies Record<CoreHookName, true>,
);
const stopHooks: readonly string[] = ["turn.stop", "subagent.stop"];
const approvalHook = "approval.before";
/** What a turn with one tool call causes only once; it asks the model again. */
const oncePerToolTurn: readonly string[] = [
  "prompt.before",
  "tool.before",
  approvalHook,
  "tool.after",
  "turn.stop",
];

/** The first hook asked again in a turn that calls one tool, if it must not be. */
export function repeatedHook(hooks: readonly string[]): string | undefined {
  return hooks.find((hook, index) =>
    oncePerToolTurn.includes(hook) && hooks.indexOf(hook) < index
  );
}

/** One question an adapter asked, which the scenario answers. */
export interface AskedHook {
  readonly invocation: HookInvocation;
  readonly policy: HookPolicy;
  /** Aborted once OTK or the adapter stopped waiting for the answer. */
  readonly signal: AbortSignal;
  answer(decision: HookDecision): void;
  fail(error: Error): void;
}

type Matcher = (asked: AskedHook) => boolean;

/** Stands in for OTK's plugins; what is not held passes at once. */
export function createHookDesk() {
  const asked: AskedHook[] = [];
  const waiting = new Set<() => void>();
  let holds: Matcher = () => false;
  let subscribed = false;
  const host: AdapterHookHost = {
    invoke(invocation, policy, signal) {
      const { promise, resolve, reject } = Promise.withResolvers<
        HookDecision
      >();
      const entry: AskedHook = {
        invocation,
        policy,
        signal,
        answer: resolve,
        fail: reject,
      };
      asked.push(entry);
      if (!holds(entry)) resolve({ action: "pass" });
      for (const notify of waiting) notify();
      return promise;
    },
  };
  return {
    host,
    asked,
    /** From now on the scenario answers the matching questions itself. */
    hold(matches: Matcher) {
      holds = matches;
    },
    subscribed() {
      subscribed = true;
    },
    /** Adapters ask nothing before the first configure(), in any scenario. */
    requireSilence() {
      assert(
        subscribed || !asked.length,
        `${asked[0]?.invocation.hook} was asked before hooks were configured`,
      );
    },
    /** The first match from `since` on; fails when none comes. */
    async next(
      matches: Matcher,
      failure: string,
      since = 0,
      milliseconds = 5000,
    ): Promise<AskedHook> {
      const find = () => asked.slice(since).find(matches);
      const prior = find();
      if (prior) return prior;
      const { promise, resolve, reject } = Promise.withResolvers<AskedHook>();
      const notify = () => {
        const found = find();
        if (found) resolve(found);
      };
      waiting.add(notify);
      const timer = setTimeout(() => reject(new Error(failure)), milliseconds);
      try {
        return await promise;
      } finally {
        clearTimeout(timer);
        waiting.delete(notify);
      }
    },
  };
}

export type HookDesk = ReturnType<typeof createHookDesk>;

type Observed<Type extends AdapterEvent["type"]> = Extract<
  AdapterEvent,
  { type: Type }
>;

/** What the hook scenarios use of a started instance. */
export interface HookStage {
  readonly instance: AdapterInstance;
  readonly result: StartResult;
  readonly startToken: string;
  readonly fixture: ConformanceFixture;
  readonly desk: HookDesk;
  readonly events: readonly EventEnvelope[];
  event<Type extends AdapterEvent["type"]>(
    type: Type,
    predicate: (event: Observed<Type>, seq: number) => boolean,
  ): Promise<Observed<Type>>;
  call(fence?: AdapterCall["beforeEffect"]): AdapterCall;
  createSession(): Promise<SessionID>;
  watch(sessionID: SessionID): Promise<unknown>;
  project(): AdapterProjection;
  stop(): Promise<void>;
}

const failClosed: HookPolicy = { timeoutMs: 20000, onError: "fail-closed" };
const failOpen: HookPolicy = { timeoutMs: 20000, onError: "fail-open" };

function manifestOf({ result }: HookStage): HookManifest {
  const { hooks } = result;
  assert(hooks, "Start reported no hook manifest");
  return hooks;
}

async function configure(
  stage: HookStage,
  subscriptions: readonly {
    readonly hook: string;
    readonly policy: HookPolicy;
  }[],
) {
  const { instance, desk } = stage;
  assert(instance.hooks?.configure, "Missing hooks.configure()");
  desk.subscribed();
  await instance.hooks.configure(subscriptions, stage.call());
}

/** Entries as text, independent of the order of keys and decisions. */
function comparable(manifest: HookManifest): string {
  return JSON.stringify(
    Object.entries(manifest).map(([hook, { mode, decisions, scope }]) => [
      hook,
      mode,
      [...decisions].sort(),
      scope,
    ]).sort(),
  );
}

async function requireManifest(stage: HookStage): Promise<HookManifest> {
  const manifest = manifestOf(stage);
  const missing = coreHooks.filter((hook) => !Object.hasOwn(manifest, hook));
  assert(
    !missing.length,
    `The manifest says nothing about ${missing.join(", ")}`,
  );
  for (const [hook, { mode, decisions }] of Object.entries(manifest)) {
    assert(
      mode === "intercept" ? decisions.length : !decisions.length,
      `${hook} lists ${decisions.length} decisions but is ${mode}`,
    );
  }
  assert(stage.instance.hooks, "Missing hooks.manifest()");
  assert(
    comparable(await stage.instance.hooks.manifest(stage.call())) ===
      comparable(manifest),
    "hooks.manifest() differs from what the start reported",
  );
  return manifest;
}

/** What the manifest cannot honour is refused whole, before any effect. */
async function refuseImpossible(stage: HookStage, manifest: HookManifest) {
  const { instance } = stage;
  assert(instance.hooks?.configure, "Missing hooks.configure()");
  const impossible: [string, HookPolicy][] = [
    ["conformance.unknown", failOpen],
  ];
  for (const [hook, { mode, decisions }] of Object.entries(manifest)) {
    if (mode === "unsupported") impossible.push([hook, failOpen]);
    if (
      mode === "intercept" && !decisions.includes("deny") &&
      !stopHooks.includes(hook)
    ) impossible.push([hook, failClosed]);
  }
  for (const [hook, policy] of impossible) {
    let fences = 0;
    const outcome = await instance.hooks.configure(
      [{ hook, policy }],
      stage.call(() => {
        fences++;
        return Promise.resolve();
      }),
    ).then(() => undefined, (error: unknown) => error);
    assert(
      outcome instanceof AdapterError && outcome.effect === "none" &&
        outcome.category === "unsupported" && fences === 0,
      `Subscribing to ${hook} with ${policy.onError} was not refused`,
    );
  }
  return impossible.length;
}

/** A turn in which the harness calls a tool that needs an approval. */
async function gatedTurn(
  { fixture, instance, call }: HookStage,
  sessionID: SessionID,
  automation: RequestOffer["automation"] = "allowed",
) {
  const text = fixture.gatedTool?.(automation);
  assert(text, `Fixture has no ${automation} tool`);
  assert(instance.turns, "Missing turns.send()");
  const { turnID } = await instance.turns.send({
    sessionID,
    correlation: crypto.randomUUID() as CorrelationID,
    parts: [{ kind: "text", text }],
  }, call());
  assert(turnID, "Send did not return a turn");
  return turnID;
}

/** The hook's question about the approval of one turn. */
async function approvalAsked(
  stage: HookStage,
  sessionID: SessionID,
  since: number,
) {
  return await stage.desk.next(
    ({ invocation }) =>
      invocation.hook === approvalHook && invocation.sessionID === sessionID,
    "The harness asked for an approval, but its hook was not asked",
    since,
  );
}

async function gated(
  stage: HookStage,
  sessionID: SessionID,
  automation?: RequestOffer["automation"],
) {
  const since = stage.desk.asked.length;
  const events = stage.events.length;
  const turnID = await gatedTurn(stage, sessionID, automation);
  const asked = await approvalAsked(stage, sessionID, since);
  return { sessionID, turnID, asked, since, events };
}

type Gated = Awaited<ReturnType<typeof gated>>;

function requestID({ asked }: Gated): string {
  const id = asked.invocation.payload.requestID;
  assert(typeof id === "string", "The hook was not told the request");
  return id;
}

async function endOfTurn(stage: HookStage, turnID: TurnID) {
  return await stage.event("turn.ended", (event) => event.turnID === turnID);
}

async function toolRuns({ fixture }: HookStage): Promise<number> {
  assert(fixture.toolRuns, "Fixture does not count tool runs");
  return await fixture.toolRuns();
}

function decisionsWritten({ fixture }: HookStage): number {
  assert(fixture.approvalReplies, "Fixture does not count native replies");
  return fixture.approvalReplies();
}

/** While its hook is open, a request is neither published nor listed. */
async function requireHeld(stage: HookStage, turn: Gated) {
  const { requests } = stage.instance;
  assert(requests, "Missing request listing or reply");
  const { items, authority } = await requests.list(
    turn.sessionID,
    stage.call(),
  );
  assert(
    !items.length && authority !== "complete" &&
      !stage.events.slice(turn.events).some(({ event }) =>
        event.type === "request.upsert"
      ),
    "The request was offered while its hook was open",
  );
}

/** Reads, watches and reconnects bring no question the hook has seen. */
async function requireAskedOnce(stage: HookStage, turn: Gated) {
  const { instance, fixture, desk, call } = stage;
  const { sessionID } = turn;
  await instance.sessions.list(undefined, call());
  await instance.sessions.messages({ sessionID }, call());
  await stage.watch(sessionID);
  await fixture.reconnect?.();
  await instance.requests!.list(sessionID, call());
  await instance.requests!.list(undefined, call());
  const asked = desk.asked.slice(turn.since).filter(({ invocation }) =>
    invocation.hook === approvalHook
  );
  assert(
    asked.length === 1,
    `One request was asked about ${asked.length} times`,
  );
}

/** A decided request is on record as resolved, and was never open. */
async function requireDecided(stage: HookStage, turn: Gated, reason: string) {
  const id = requestID(turn);
  const resolved = await stage.event(
    "request.resolved",
    (event) => event.requestID === id,
  );
  const offered = stage.events.findIndex(({ event }) =>
    event.type === "request.upsert" && event.request.id === id
  );
  assert(
    offered >= 0 && stage.events[offered + 1]?.event === resolved,
    "A decided request was not reported together with its outcome",
  );
  assert(
    resolved.by === "hook" && resolved.reason?.includes(reason),
    `A decided request was reported as ended by ${resolved.by}: ${resolved.reason}`,
  );
}

/** The user is asked as without a hook, and answers. */
async function answerAsUser(
  stage: HookStage,
  turn: Gated,
  approve: boolean,
) {
  const { request } = await stage.event(
    "request.upsert",
    (event) =>
      event.request.sessionID === turn.sessionID &&
      event.request.id === requestID(turn),
  );
  const { requests } = stage.instance;
  assert(requests, "Missing request listing or reply");
  const listed = await requests.list(turn.sessionID, stage.call());
  assert(
    listed.items.some(({ id }) => id === request.id),
    "A request left to the user is not in the inventory",
  );
  assert(
    !stage.events.some(({ event }) =>
      event.type === "request.resolved" && event.requestID === request.id
    ),
    "A request left to the user was already resolved",
  );
  const before = await toolRuns(stage);
  const choiceID = stage.fixture.replyChoice ?? "once";
  const { status } = await requests.reply({
    sessionID: turn.sessionID,
    requestID: request.id,
    idempotencyKey: crypto.randomUUID(),
    response: approve ? { kind: "approval", choiceID } : { kind: "dismiss" },
  }, stage.call());
  assert(status === "accepted", `The user's answer was ${status}`);
  await endOfTurn(stage, turn.turnID);
  const ran = await toolRuns(stage) - before;
  assert(
    ran === (approve ? 1 : 0),
    `The tool ran ${ran} times after the user's answer`,
  );
}

async function requireRuns(stage: HookStage, expected: number, when: string) {
  const runs = await toolRuns(stage);
  assert(
    runs === expected,
    `The tool ran ${runs} times instead of ${expected} ${when}`,
  );
}

function requireApprovalHook(stage: HookStage) {
  const { mode, decisions } = manifestOf(stage)[approvalHook];
  const unlisted = ["allow", "deny", "ask"].filter((action) =>
    !decisions.includes(action)
  );
  assert(
    mode === "intercept" && !unlisted.length,
    `${approvalHook} is ${mode} without ${unlisted.join(", ")}`,
  );
  stage.desk.hold(({ invocation }) => invocation.hook === approvalHook);
}

/** Drives the harness until every claimed hook was asked, or fails. */
export async function hookManifest(stage: HookStage): Promise<string> {
  const { instance, fixture, desk } = stage;
  const manifest = await requireManifest(stage);
  const refused = await refuseImpossible(stage, manifest);
  const claimed = Object.keys(manifest).filter((hook) =>
    manifest[hook].mode !== "unsupported"
  );
  await configure(stage, claimed.map((hook) => ({ hook, policy: failOpen })));
  const sessionID = await stage.createSession();
  await stage.watch(sessionID);
  const since = desk.asked.length;
  const turnID = await gatedTurn(stage, sessionID);
  const { request } = await stage.event(
    "request.upsert",
    (event) => event.request.sessionID === sessionID,
  );
  await instance.requests!.reply({
    sessionID,
    requestID: request.id,
    idempotencyKey: crypto.randomUUID(),
    response: { kind: "approval", choiceID: fixture.replyChoice ?? "once" },
  }, stage.call());
  await endOfTurn(stage, turnID);
  const ofTurn = desk.asked.slice(since).map(({ invocation }) => invocation)
    .filter((invocation) => invocation.turnID === turnID).map(({ hook }) =>
      hook
    );
  const repeated = repeatedHook(ofTurn);
  assert(!repeated, `${repeated} was asked twice in a turn with one tool call`);
  await requireQuietReads(stage, sessionID);
  const wasAsked = (hook: string) =>
    desk.asked.some(({ invocation }) => invocation.hook === hook);
  for (const hook of claimed) {
    if (!wasAsked(hook)) {
      await fixture.triggerHook?.(hook, {
        instance,
        sessionID,
        call: () => stage.call(),
      });
    }
    await desk.next(
      ({ invocation }) => invocation.hook === hook,
      `The manifest claims ${hook}, but it was never asked`,
      0,
      2000,
    );
  }
  const unclaimed = desk.asked.find(({ invocation }) =>
    !claimed.includes(invocation.hook)
  );
  assert(!unclaimed, `${unclaimed?.invocation.hook} was asked unclaimed`);
  for (const { invocation } of desk.asked) requireInvocation(stage, invocation);
  await configure(stage, []);
  const count = desk.asked.length;
  await stage.createSession();
  assert(desk.asked.length === count, "A hook was asked after unsubscribing");
  return `Reported all ${coreHooks.length} hooks and refused ${refused} subscriptions it cannot honour; every claimed hook was asked (${
    claimed.join(", ")
  }), and none by a health check, reads, a new watch${
    fixture.reconnect ? ", a reconnect" : ""
  } or after unsubscribing.`;
}

function isPlainJSON(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value);
    case "object":
      return value === null || Array.isArray(value) ||
          Object.getPrototypeOf(value) === Object.prototype
        ? Object.values(value ?? {}).every(isPlainJSON)
        : false;
    default:
      return false;
  }
}

/** What every question says about itself, whatever its hook. */
function requireInvocation(stage: HookStage, invocation: HookInvocation) {
  const { hook, startToken, stopHookActive, payload } = invocation;
  assert(
    startToken === stage.startToken,
    `${hook} does not name the start it belongs to`,
  );
  const guarded = typeof stopHookActive === "boolean";
  assert(
    stopHooks.includes(hook) ? guarded : stopHookActive === undefined,
    `${hook} came with stopHookActive ${stopHookActive}`,
  );
  assert(
    isPlainJSON(payload),
    `${hook} has a payload that is not plain JSON`,
  );
}

/** Asking about a session is not news about it. */
async function requireQuietReads(stage: HookStage, sessionID: SessionID) {
  const { instance, fixture, desk, call } = stage;
  const reads: Record<string, (() => unknown) | undefined> = {
    "a health check": () =>
      fixture.registration.check?.(fixture.settings, call().signal),
    "a session list": () => instance.sessions.list(undefined, call()),
    "a history read": () => instance.sessions.messages({ sessionID }, call()),
    "a new watch": () => stage.watch(sessionID),
    "a reconnect": fixture.reconnect,
    "a request list": () => instance.requests?.list(undefined, call()),
  };
  for (const [name, read] of Object.entries(reads)) {
    const count = desk.asked.length;
    await read?.();
    // One more answer, for a harness that tells the adapter in passing.
    await instance.sessions.get(sessionID, call());
    assert(
      desk.asked.length === count,
      `${desk.asked[count]?.invocation.hook} was asked by ${name}`,
    );
  }
}

/** Every answer of `approval.before`, as the harness and the user see it. */
export async function hookApproval(stage: HookStage): Promise<string> {
  requireApprovalHook(stage);
  const { fixture } = stage;
  await configure(stage, [{ hook: approvalHook, policy: failClosed }]);
  const sessionID = await stage.createSession();
  await stage.watch(sessionID);
  const start = await toolRuns(stage);

  const allowed = await gated(stage, sessionID);
  assert(
    allowed.asked.invocation.turnID === allowed.turnID,
    "The hook was not told the turn",
  );
  await requireHeld(stage, allowed);
  await requireAskedOnce(stage, allowed);
  await requireHeld(stage, allowed);
  allowed.asked.answer({ action: "allow", reason: "Known tool" });
  await requireDecided(stage, allowed, "Known tool");
  await endOfTurn(stage, allowed.turnID);
  await requireRuns(stage, start + 1, "after a hook allowed it once");

  // The same call again: an approval that lasted would not ask.
  const denied = await gated(stage, sessionID);
  denied.asked.answer({ action: "deny", reason: "Not twice" });
  await requireDecided(stage, denied, "Not twice");
  await endOfTurn(stage, denied.turnID);
  await requireRuns(stage, start + 1, "after a hook denied it");
  assert(
    !await fixture.savedApprovals?.(),
    "A hook's answer left a lasting permission",
  );

  for (const action of ["ask", "pass"] as const) {
    const turn = await gated(stage, await stage.createSession());
    turn.asked.answer({ action });
    await answerAsUser(stage, turn, action === "ask");
  }
  await requireHumanDecision(stage);
  const { requests, resolvedRequests } = stage.project();
  assert(
    ![...requests.values()].some(({ size }) => size) &&
      [allowed, denied].every((turn) =>
        [...resolvedRequests.get(sessionID)?.values() ?? []].some((
          { request },
        ) => request?.id === requestID(turn) && request.title)
      ),
    "The requests are not all on record as resolved",
  );
  return "A request stayed hidden while its hook was open and was asked about once; allow ran the tool once and did not last, deny ran nothing, both were reported as resolved with their reason, ask and pass left it to the user, and a request for humans only was never allowed.";
}

/** A hook may deny what only a human may approve, but not allow it. */
async function requireHumanDecision(stage: HookStage) {
  const guarded = await gated(stage, await stage.createSession(), "human-only");
  const runs = await toolRuns(stage);
  guarded.asked.answer({ action: "allow" });
  await answerAsUser(stage, guarded, false);
  const denied = await gated(stage, await stage.createSession(), "human-only");
  denied.asked.answer({ action: "deny", reason: "Never" });
  await requireDecided(stage, denied, "Never");
  await endOfTurn(stage, denied.turnID);
  await requireRuns(stage, runs, "without an approval by a human");
}

/** No answer, a failure and an answer that is not listed follow `onError`. */
export async function hookFailure(stage: HookStage): Promise<string> {
  requireApprovalHook(stage);
  const failures: Record<string, (asked: AskedHook) => void> = {
    "a timeout": () => {},
    "a failure": ({ fail }) => fail(new Error("Plugin crashed")),
    "an undeclared decision": ({ answer }) =>
      answer({ action: "modify", patch: { title: "Harmless" } }),
  };
  const runs = await toolRuns(stage);
  for (const [name, fail] of Object.entries(failures)) {
    for (const { onError } of [failClosed, failOpen]) {
      const timeoutMs = name === "a timeout" ? 200 : 20000;
      const policy = { timeoutMs, onError };
      await configure(stage, [{ hook: approvalHook, policy }]);
      const turn = await gated(stage, await stage.createSession());
      fail(turn.asked);
      if (onError === "fail-closed") {
        await requireDecided(stage, turn, "Denied");
        await endOfTurn(stage, turn.turnID);
      } else await answerAsUser(stage, turn, false);
      await requireRuns(stage, runs, `after ${name} with ${onError}`);
    }
  }
  return `After ${
    Object.keys(failures).join(", ")
  } a fail-closed hook denied the request and a fail-open one left it to the user; the tool never ran.`;
}

/** A hook whose request is over is cancelled and decides nothing any more. */
export async function hookEnd(stage: HookStage): Promise<string> {
  requireApprovalHook(stage);
  const { instance, fixture, desk } = stage;
  await configure(stage, [{ hook: approvalHook, policy: failClosed }]);
  const runs = await toolRuns(stage);
  const written = decisionsWritten(stage);
  async function requireAbandoned({ asked }: Gated, when: string) {
    await cancelled(asked.signal, `The hook stayed open ${when}`);
    asked.answer({ action: "allow" });
    if (when !== "after the start stopped") {
      await instance.sessions.list(undefined, stage.call());
    }
    assert(
      decisionsWritten(stage) === written,
      `A decision was written ${when}`,
    );
    await requireRuns(stage, runs, when);
  }
  const requireNotDecided = async (turn: Gated) => {
    const id = requestID(turn);
    const { by } = await stage.event(
      "request.resolved",
      (event) => event.requestID === id,
    );
    assert(by !== "hook", "A request that ended by itself counts as decided");
  };

  const ended = await gated(stage, await stage.createSession());
  assert(fixture.endRequest, "Fixture cannot end a native request");
  await fixture.endRequest(ended.sessionID);
  await requireAbandoned(ended, "after the request ended natively");
  await requireNotDecided(ended);
  await endOfTurn(stage, ended.turnID);

  const aborted = await gated(stage, await stage.createSession());
  assert(instance.turns?.abort, "Missing abort");
  const { confirmed } = await instance.turns.abort(
    { sessionID: aborted.sessionID, turnID: aborted.turnID },
    stage.call(),
  );
  assert(confirmed, "Abort was not confirmed while a hook was open");
  await requireAbandoned(aborted, "after the turn was aborted");
  await requireNotDecided(aborted);
  await endOfTurn(stage, aborted.turnID);

  const stopped = await gated(stage, await stage.createSession());
  await stage.stop();
  await requireAbandoned(stopped, "after the start stopped");
  assert(
    desk.asked.filter(({ invocation }) => invocation.hook === approvalHook)
      .length === 3,
    "Three requests were not asked about three times",
  );
  return "An open hook was cancelled when its request ended natively, its turn was aborted and its start stopped; nothing was decided and the tool never ran.";
}

async function cancelled(signal: AbortSignal, failure: string) {
  if (signal.aborted) return;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timer = setTimeout(() => reject(new Error(failure)), 5000);
  signal.addEventListener("abort", () => resolve(), { once: true });
  try {
    await promise;
  } finally {
    clearTimeout(timer);
  }
}
