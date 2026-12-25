// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterCall,
  AdapterError,
  type AdapterEvent,
  type AdapterRegistration,
  type ConformanceDriver,
  type ConformanceScenario,
  type CorrelationID,
  type DeliveryEvidence,
  evidenceMarkdown,
  type MessageFact,
  type MessageID,
  type PartID,
  type ReadCall,
  type ReplyReceipt,
  type RequestID,
  type RequestOffer,
  runAdapterConformance,
  type SessionCapabilities,
  type SessionID,
  type SessionSummary,
  type TaskID,
  type TurnCapability,
  type TurnID,
  type WatchID,
} from "../mod.ts";
import { undeclaredCapabilities } from "../capability-check.ts";
import { repeatedHook } from "../conformance-hooks.ts";
import {
  type HookMutant,
  type HookVariant,
  ReferenceHooks,
} from "./hook-reference.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

type Mutant =
  | "leaking-stop"
  | "bad-cut-offset"
  | "wedged-recovery"
  | "dishonest-capabilities"
  | "anonymous-callback"
  | "revived-callback"
  | "unreported-abort"
  | "dropped-part"
  | "converted-delivery"
  | "silent-queue"
  | "frozen-evidence"
  | "late-watermark"
  | "boundless-watermark"
  | "idle-watermark"
  | "cached-inventory"
  | "ignored-ready"
  | "dropped-events"
  | HookMutant
  | HookVariant;
const referenceCapabilities: SessionCapabilities = {
  watchTranscript: true,
  send: true,
  deliveryModes: ["send"],
  abort: true,
  createSession: true,
  requests: true,
};

function reportedCapabilities(mutant?: Mutant): SessionCapabilities {
  switch (mutant) {
    case "dishonest-capabilities":
      return { ...referenceCapabilities, quota: true };
    case "unreported-abort":
      return { ...referenceCapabilities, abort: undefined };
    default:
      return referenceCapabilities;
  }
}

const firstPrefix = "First 🐈";
const secondPrefix = "Second 🐕";
const suffix = " done.";
/** More events than OTK queues before it revokes a start. */
const floodChunks = 2100;
const floodText = "x".repeat(floodChunks);

type Admission = Awaited<ReturnType<TurnCapability["send"]>>;

interface ReferenceTurn {
  readonly admission: Admission & { readonly turnID: TurnID };
  status: DeliveryEvidence["status"];
  readonly uncertain: boolean;
  revision: number;
  replacementCut: boolean;
  offer?: RequestOffer;
  finish: (outcome?: "completed" | "interrupted") => void;
}

interface ReferenceSession {
  readonly summary: SessionSummary;
  readonly messages: MessageFact[];
  readonly deliveries: Map<CorrelationID, ReferenceTurn>;
  readonly closed: Map<RequestID, ReplyReceipt["status"]>;
  watch?: WatchID;
  turn?: ReferenceTurn;
}

function referenceDriver(mutant?: Mutant): ConformanceDriver {
  function open(scenario: ConformanceScenario) {
    const counts = { toolRuns: 0, approvalReplies: 0, savedApprovals: 0 };
    let hooks: ReferenceHooks | undefined;
    let gates = 0;
    const releases = new Set<ReferenceTurn["finish"]>();
    const handles = new Set<{ close(): void }>();
    function openHandle() {
      const handle = {
        close() {
          handles.delete(handle);
        },
      };
      handles.add(handle);
      return handle;
    }
    let writes = 0;
    let loseReceipt = false;
    let duringSessionList: (() => Promise<void>) | undefined;
    const registration: AdapterRegistration = {
      apiVersion: 1,
      kind: "reference",
      displayName: "Reference fixture",
      description: "An independent in-memory adapter",
      check(settings) {
        if (mutant === "probing-hooks") hooks?.observe("session.start");
        switch (settings.tool) {
          case "absent":
            return Promise.resolve({ status: "missing" });
          case "unidentified":
            return Promise.resolve({ status: "unknown" });
          default:
            return Promise.resolve({ status: "present" });
        }
      },
      create(context) {
        let startToken: string | undefined;
        let handle: { close(): void } | undefined;
        let runtimeID = crypto.randomUUID();
        const sessions = new Map<SessionID, ReferenceSession>();
        function error(
          category: string,
          effect: AdapterError["effect"] = "none",
        ) {
          return new AdapterError({
            category,
            effect,
            code: category,
            message: category,
            retry: "never",
          });
        }
        function active(call: ReadCall) {
          if (
            !startToken || call.startToken !== startToken || call.signal.aborted
          ) throw error("aborted");
        }
        /** In-memory mutations cannot fail halfway, so only the fence can. */
        async function fenced<T>(call: AdapterCall, mutate: () => T) {
          try {
            await call.beforeEffect();
          } catch {
            throw error("aborted");
          }
          return mutate();
        }
        function watermark(): number {
          return mutant === "idle-watermark" ? 0 : context.sink.seq;
        }
        let cachedOffers: readonly RequestOffer[] = [];
        function pendingOffers(id: SessionID | undefined, call: ReadCall) {
          const offer = id && session(id, call).turn?.offer;
          if (offer) cachedOffers = [offer];
          if (mutant === "cached-inventory") return cachedOffers;
          return offer ? [offer] : [];
        }
        function session(id: SessionID, call: ReadCall) {
          active(call);
          const state = sessions.get(id);
          if (!state) throw error("not-found");
          return state;
        }
        const ownHooks = hooks = new ReferenceHooks(context, counts, mutant);
        let ready: Promise<void> | undefined;
        function emit(event: AdapterEvent) {
          if (!startToken) return;
          const asked = context.sink.emit(event).ready;
          if (!asked || asked === ready) return;
          ready = asked;
          void asked.then(() => ready = undefined);
        }
        function transcript(row: ReferenceSession, event: AdapterEvent) {
          if (row.watch) emit(event);
        }
        function append(row: ReferenceSession, message: MessageFact) {
          row.messages.push(message);
          transcript(row, {
            type: "message.upsert",
            mode: "full",
            sessionID: row.summary.id,
            message,
          });
        }
        function startTurn(
          row: ReferenceSession,
          correlation: CorrelationID,
          text: string,
        ): ReferenceTurn {
          const sessionID = row.summary.id;
          const assistant = crypto.randomUUID() as MessageID;
          const turnID = crypto.randomUUID() as TurnID;
          const messageID = crypto.randomUUID() as MessageID;
          const admission = {
            correlation,
            disposition: "started",
            turnID,
            messageID,
          };
          const partID = `${assistant}:text` as PartID;
          let prefix = text === "second" ? secondPrefix : firstPrefix;
          const part = { id: partID, kind: "text" as const, text: prefix };
          const turn: ReferenceTurn = {
            admission,
            status: "running",
            revision: 1,
            replacementCut: false,
            uncertain: loseReceipt,
            finish,
          };
          row.turn = turn;
          row.deliveries.set(correlation, turn);
          emit({
            type: "turn.started",
            sessionID,
            turn: {
              id: turnID,
              trigger: "prompt",
              consumedInputs: [correlation],
            },
          });
          append(row, {
            id: messageID,
            role: "user",
            order: row.messages.length,
            turnID,
            parts: [{ id: `${messageID}:text` as PartID, kind: "text", text }],
          });
          const order = row.messages.length;
          append(row, {
            id: assistant,
            role: "assistant",
            order,
            turnID,
            parts: [{ ...part, text: "" }],
          });
          row.messages[order] = { ...row.messages[order], parts: [part] };
          transcript(row, {
            type: "part.delta",
            sessionID,
            messageID: assistant,
            partID,
            field: "text",
            offset: 0,
            text: prefix,
            baseRevision: 0,
            revision: 1,
          });
          /** Streams one character per event, waiting whenever OTK asks to. */
          async function flood() {
            for (const text of floodText) {
              if (mutant !== "ignored-ready" && mutant !== "dropped-events") {
                await ready;
              }
              if (row.turn !== turn) return;
              const offset = prefix.length;
              prefix += text;
              const parts = [{ ...part, text: prefix }];
              row.messages[order] = { ...row.messages[order], parts };
              if (mutant === "dropped-events" && ready) continue;
              transcript(row, {
                type: "part.delta",
                sessionID,
                messageID: assistant,
                partID,
                field: "text",
                offset,
                text,
                baseRevision: turn.revision,
                revision: ++turn.revision,
              });
            }
          }
          const gated = /^gate (allowed|human-only) /.exec(text)?.[1];
          const taskID = `${assistant}:task` as TaskID;
          const tool = {
            id: `${assistant}:tool` as PartID,
            kind: "tool" as const,
            name: "Fixture tool",
            status: "failed" as const,
            error: "exit code 7",
            input: { fixture: true },
            output: "fixture output",
          };
          if (gated) {
            ownHooks.askApproval({
              id: crypto.randomUUID() as RequestID,
              sessionID,
              kind: "approval",
              title: "Run the gated tool",
              action: "fixture",
              turnID,
              runtimeID,
              lifetime: "callback",
              automation: gated === "allowed" ? "allowed" : "human-only",
              choices: [{ id: "once", label: "Allow once", scope: "once" }],
            }, {
              emit,
              finish,
              offer: (request) => turn.offer = request,
            });
          } else if (
            text !== "second" &&
            (scenario === "approval" || scenario === "runtime-restart" ||
              scenario === "pull-watermark")
          ) {
            turn.offer = {
              id: crypto.randomUUID() as RequestID,
              sessionID,
              kind: "approval",
              title: "Run the fixture tool",
              action: "fixture",
              turnID,
              runtimeID: mutant === "anonymous-callback"
                ? undefined
                : runtimeID,
              lifetime: "callback",
              automation: "human-only",
              choices: [{ id: "once", label: "Allow once", scope: "once" }],
            };
            emit({ type: "request.upsert", request: turn.offer });
            emit({
              type: "task.upsert",
              task: {
                id: taskID,
                sessionID,
                turnID,
                runtimeID,
                title: "Fixture tool",
                status: "running",
                lifetime: "runtime",
              },
            });
          } else if (scenario === "backpressure") {
            const flooding = flood();
            releases.add(() => void flooding.then(() => finish()));
          } else {
            releases.add(finish);
          }
          return turn;

          function finish(outcome: "completed" | "interrupted" = "completed") {
            if (row.turn !== turn) return;
            releases.delete(finish);
            if (mutant !== "frozen-evidence") {
              turn.status = outcome === "completed" ? "completed" : "failed";
            }
            if (!(turn.uncertain && mutant === "wedged-recovery")) {
              row.turn = undefined;
            }
            if (outcome === "completed") {
              const baseRevision = turn.revision;
              const offset = mutant === "bad-cut-offset" && turn.replacementCut
                ? [...prefix].length
                : prefix.length;
              transcript(row, {
                type: "part.delta",
                sessionID,
                messageID: assistant,
                partID,
                field: "text",
                offset,
                text: suffix,
                baseRevision,
                revision: ++turn.revision,
              });
              const final = { ...part, text: prefix + suffix };
              transcript(row, {
                type: "part.final",
                sessionID,
                messageID: assistant,
                partID,
                part: final,
                revision: ++turn.revision,
              });
              const parts = text !== "second" && scenario === "approval"
                ? [final, tool]
                : [final];
              if (parts.length === 2) {
                transcript(row, {
                  type: "part.final",
                  sessionID,
                  messageID: assistant,
                  partID: tool.id,
                  part: tool,
                  revision: 1,
                });
                emit({
                  type: "task.ended",
                  sessionID,
                  taskID,
                  status: "failed",
                });
              }
              row.messages[order] = { ...row.messages[order], parts };
            } else if (turn.offer && !gated) {
              emit({
                type: "task.ended",
                sessionID,
                taskID,
                status: "interrupted",
              });
            }
            if (gated) ownHooks.turnStopped(sessionID, turnID, outcome);
            emit({
              type: "turn.ended",
              sessionID,
              turnID,
              outcome,
              resumable: outcome === "interrupted",
            });
          }
        }
        return {
          start(call) {
            if (startToken) throw error("conflict");
            call.signal.throwIfAborted();
            startToken = call.startToken;
            handle = openHandle();
            emit({ type: "status", state: "connected" });
            return Promise.resolve({
              capabilities: reportedCapabilities(mutant),
              hooks: ownHooks.reported,
            });
          },
          stop(call) {
            if (call.startToken !== startToken) return Promise.resolve();
            ownHooks.stop();
            startToken = undefined;
            if (mutant !== "leaking-stop") handle?.close();
            return Promise.resolve();
          },
          sessions: {
            async list(_query, call) {
              active(call);
              const asOf = watermark();
              const items = [...sessions.values()].map((row) => row.summary);
              const change = duringSessionList;
              duringSessionList = undefined;
              await change?.();
              return {
                items,
                authority: "complete",
                asOf: mutant === "late-watermark" ? watermark() : asOf,
              };
            },
            get(id, call) {
              active(call);
              return Promise.resolve({
                session: sessions.get(id)?.summary ?? null,
                authority: "live",
                asOf: watermark(),
              });
            },
            async create(_input, call) {
              active(call);
              return await fenced(call, () => {
                const id = crypto.randomUUID() as SessionID;
                const summary: SessionSummary = {
                  id,
                  activity: {
                    activeTurnIDs: [],
                    authority: "live",
                    work: "none",
                  },
                };
                sessions.set(id, {
                  summary,
                  messages: [],
                  closed: new Map(),
                  deliveries: new Map(),
                });
                emit({ type: "session.upsert", session: summary });
                ownHooks.observe("session.start", id);
                return { session: summary };
              });
            },
            messages(query, call) {
              const row = session(query.sessionID, call);
              if (mutant === "replaying-hooks" && !row.turn) {
                ownHooks.observe("tool.before", query.sessionID);
              }
              return Promise.resolve({
                sessionID: query.sessionID,
                snapshotID: "snapshot",
                historyRevision: "history",
                items: structuredClone(row.messages),
                authority: "complete",
                coverage: "complete",
                asOf: watermark(),
              });
            },
          },
          transcripts: {
            watch(id, call) {
              const row = session(id, call);
              const watchID = crypto.randomUUID() as WatchID;
              if (mutant === "rewatching-hooks" && row.watch && !row.turn) {
                ownHooks.observe("session.start", id);
              }
              row.watch = watchID;
              if (row.turn) {
                row.turn.revision = 0;
                row.turn.replacementCut = true;
              }
              emit({
                type: "transcript.reset",
                sessionID: id,
                watchID,
                consistency: "cut",
                coverage: "complete",
                historyRevision: "history",
                messages: structuredClone(row.messages),
              });
              return Promise.resolve({ watchID });
            },
            unwatch(id, watchID, call) {
              const row = session(id, call);
              if (row.watch === watchID) row.watch = undefined;
              return Promise.resolve();
            },
          },
          turns: {
            async send(input, call) {
              const row = session(input.sessionID, call);
              const texts = input.parts.flatMap((part) =>
                part.kind === "text" ? [part.text] : []
              );
              if (
                (texts.length !== input.parts.length &&
                  mutant !== "dropped-part") ||
                ((input.delivery ?? "send") !== "send" &&
                  mutant !== "converted-delivery")
              ) throw error("unsupported");
              const prior = row.deliveries.get(input.correlation);
              if (prior) return prior.admission;
              if (row.turn) throw error("busy");
              return await fenced(call, () => {
                writes++;
                ownHooks.observe("prompt.before", input.sessionID);
                const turn = startTurn(row, input.correlation, texts.join(""));
                if (loseReceipt) {
                  loseReceipt = false;
                  throw error("unavailable", "uncertain");
                }
                return turn.admission;
              });
            },
            lookup(id, correlation, call) {
              const turn = session(id, call).deliveries.get(correlation);
              if (!turn) return Promise.resolve({ status: "lost" as const });
              const { turnID, messageID } = turn.admission;
              return Promise.resolve({
                status: turn.status,
                turnID,
                messageID,
              });
            },
            async abort(input, call) {
              const row = session(input.sessionID, call);
              const turn = row.turn;
              if (!turn) return { confirmed: false };
              return await fenced(call, () => {
                ownHooks.endRequest(input.sessionID, "cancelled");
                turn.finish("interrupted");
                if (turn.offer) {
                  row.closed.set(
                    turn.offer.id,
                    mutant === "revived-callback" ? "accepted" : "expired",
                  );
                }
                if (scenario === "runtime-restart") {
                  const previousRuntimeID = runtimeID;
                  runtimeID = crypto.randomUUID();
                  emit({
                    type: "runtime.restarted",
                    scope: "instance",
                    previousRuntimeID,
                    runtimeID,
                  });
                  emit({ type: "status", state: "connected" });
                }
                return {
                  confirmed: true,
                  ...(mutant === "silent-queue" ? {} : { remainingQueued: [] }),
                };
              });
            },
          },
          requests: {
            list(id, call) {
              if (mutant === "repeated-question") ownHooks.askAgain();
              return Promise.resolve({
                items: pendingOffers(id, call),
                authority: ownHooks.holding ? "partial" : "complete",
                asOf: mutant === "boundless-watermark"
                  ? Number.MAX_SAFE_INTEGER
                  : watermark(),
              });
            },
            async reply(input, call) {
              const row = session(input.sessionID, call);
              const closed = row.closed.get(input.requestID);
              if (closed) return { status: closed };
              const turn = row.turn;
              if (!turn || turn.offer?.id !== input.requestID) {
                throw error("gone");
              }
              return await fenced(call, () => {
                row.closed.set(input.requestID, "already-resolved");
                emit({
                  type: "request.resolved",
                  sessionID: input.sessionID,
                  requestID: input.requestID,
                  by: "reply",
                });
                if (input.response.kind === "approval") {
                  ownHooks.toolRan(turn.offer!);
                }
                turn.offer = undefined;
                turn.finish();
                return { status: "accepted" as const };
              });
            },
          },
          hooks: ownHooks.control((call) => active(call)),
        };
      },
    };
    return Promise.resolve(
      {
        registration,
        settings: {},
        missingSettings: { tool: "absent" },
        unknownSettings: { tool: "unidentified" },
        prompt: "first",
        secondPrompt: "second",
        finalText: scenario === "admission-and-stream" ||
            scenario === "mid-turn-watch" ||
            scenario === "instance-isolation" || scenario === "approval"
          ? firstPrefix + suffix
          : scenario === "backpressure"
          ? firstPrefix + floodText + suffix
          : undefined,
        secondText: secondPrefix + suffix,
        toolExitCode: 7,
        release() {
          for (const finish of releases) finish();
        },
        armAdmissionFault() {
          loseReceipt = true;
        },
        promptWrites() {
          return writes;
        },
        async restart(instance, sessionID, call) {
          await instance.turns!.abort!({ sessionID }, call);
        },
        duringSessionList(change) {
          duringSessionList = change;
        },
        gatedTool: (automation) => `gate ${automation} ${++gates}`,
        toolRuns: () => counts.toolRuns,
        approvalReplies: () => counts.approvalReplies,
        savedApprovals: () => counts.savedApprovals,
        async endRequest(sessionID) {
          await Promise.resolve();
          hooks!.endRequest(sessionID, "native");
        },
        assertClean() {
          expect(handles.size === 0, "Reference native handle leak");
        },
      } satisfies Awaited<ReturnType<ConformanceDriver["open"]>>,
    );
  }
  return {
    name: mutant ?? "In-memory reference",
    proof: "Conformance proven",
    open,
  };
}

Deno.test("reference passes every tightened adapter conformance proof", async () => {
  const report = await runAdapterConformance(referenceDriver());
  expect(
    report.rows.length === 15 &&
      report.rows.every((row) => row.state === "Conformance proven"),
    evidenceMarkdown(report),
  );
});

Deno.test("only hooks bound to the turn or its one tool call may not repeat", () => {
  const turn = ["model.before", "tool.before", "tool.after", "model.before"];
  expect(!repeatedHook([...turn, "turn.stop"]), "A model request repeats");
  for (const hook of ["tool.before", "tool.after"]) {
    expect(repeatedHook([...turn, hook]) === hook, `${hook} was not caught`);
  }
});

Deno.test("conformance accepts an adapter that reports several model requests of one turn", async () => {
  const report = await runAdapterConformance(referenceDriver("model-requests"));
  expect(
    report.rows.every((row) => row.state === "Conformance proven"),
    evidenceMarkdown(report),
  );
});

Deno.test("conformance detects stop leaks, broken cuts, wedged uncertain writes, silently changed input, dishonest reports, wrong watermarks, ignored backpressure, and broken hooks", async () => {
  const mutants = [
    ["leaking-stop", "lifecycle", "Reference native handle leak"],
    ["dishonest-capabilities", "lifecycle", "quota.list"],
    ["unreported-abort", "abort", "did not report abort"],
    ["dropped-part", "admission-and-stream", "Unsupported part kind"],
    ["converted-delivery", "admission-and-stream", "Unsupported delivery mode"],
    ["silent-queue", "abort", "no queued prompt remains"],
    ["frozen-evidence", "effect-fence", "Completed prompt was reported as"],
    ["bad-cut-offset", "mid-turn-watch", "wrong UTF-16 offset or revision"],
    ["wedged-recovery", "effect-fence", "busy"],
    ["anonymous-callback", "approval", "does not name its runtime"],
    ["anonymous-callback", "runtime-restart", "does not name its runtime"],
    ["revived-callback", "runtime-restart", "reported as accepted"],
    ["late-watermark", "pull-watermark", "created while it was read"],
    ["boundless-watermark", "pull-watermark", "early request inventory"],
    ["cached-inventory", "pull-watermark", "current request inventory"],
    ["idle-watermark", "pull-watermark", "sessions.list was stamped 0"],
    ["ignored-ready", "backpressure", "did not wait for ready: 2048"],
    ["dropped-events", "backpressure", "Live transcript has a gap"],
    ["partial-manifest", "hook-manifest", "says nothing about model.before"],
    ["split-manifest", "hook-manifest", "differs from what the start"],
    ["idle-decisions", "hook-manifest", "lists 1 decisions but is observe"],
    ["silent-claim", "hook-manifest", "claims turn.stop, but it was never"],
    ["unlisted-hook", "hook-manifest", "tool.after was asked unclaimed"],
    ["obliging-configure", "hook-manifest", "fail-open was not refused"],
    ["careless-configure", "hook-manifest", "fail-closed was not refused"],
    ["double-report", "hook-manifest", "tool.before was asked twice"],
    ["missing-loop-guard", "hook-manifest", "stopHookActive undefined"],
    ["native-payload", "hook-manifest", "not plain JSON"],
    ["probing-hooks", "hook-manifest", "asked by a health check"],
    ["replaying-hooks", "hook-manifest", "asked by a history read"],
    ["rewatching-hooks", "hook-manifest", "asked by a new watch"],
    ["deaf-unsubscribe", "hook-manifest", "after unsubscribing"],
    ["eager-hooks", "lifecycle", "asked before hooks were configured"],
    ["early-offer", "hook-approval", "offered while its hook was open"],
    ["repeated-question", "hook-approval", "asked about"],
    ["lasting-allow", "hook-approval", "its hook was not asked"],
    ["saved-allow", "hook-approval", "lasting permission"],
    ["ignored-allow", "hook-approval", "reported as ended by"],
    ["ignored-deny", "hook-approval", "2 times instead of 1"],
    ["hidden-decision", "hook-approval", "not reported together"],
    ["wordless-decision", "hook-approval", "reported as ended by hook"],
    ["deciding-ask", "hook-approval", "is not in the inventory"],
    ["automated-human", "hook-approval", "is not in the inventory"],
    ["timeout-allows", "hook-failure", "ended by hook: Allowed"],
    ["failure-allows", "hook-failure", "ended by hook: Allowed"],
    ["converted-decision", "hook-failure", "ended by hook: Allowed"],
    ["always-closed", "hook-failure", "is not in the inventory"],
    ["deaf-to-end", "hook-end", "after the request ended natively"],
    ["deaf-to-abort", "hook-end", "after the turn was aborted"],
    ["parting-denial", "hook-end", "after the start stopped"],
  ] as const;
  const missed: string[] = [];
  for (const [mutant, scenario, detail] of mutants) {
    const driver = referenceDriver(mutant);
    const report = await runAdapterConformance({
      ...driver,
      open: async (name, signal) =>
        name === scenario
          ? await driver.open(name, signal)
          : { state: "Unsupported", detail: "Not this mutant's scenario" },
    });
    const row = report.rows.find((row) => row.scenario === scenario);
    if (row?.state !== "Failed" || !row.detail.includes(detail)) {
      missed.push(`${mutant}: ${row?.state} ${row?.detail}`);
    }
  }
  expect(!missed.length, missed.join("\n"));
});

Deno.test("conformance bounds a stalled driver and leaves the original failure visible", async () => {
  const reference = referenceDriver();
  let cancelled = false;
  const report = await runAdapterConformance({
    ...reference,
    deadlineMs: 25,
    async open(scenario, signal) {
      if (scenario === "probe") {
        signal.addEventListener("abort", () => cancelled = true, {
          once: true,
        });
        return await new Promise(() => {});
      }
      if (scenario === "lifecycle") {
        const fixture = await reference.open(scenario, signal);
        expect(
          !("state" in fixture),
          "Reference lifecycle fixture was skipped",
        );
        return {
          ...fixture,
          registration: {
            ...fixture.registration,
            create() {
              throw new Error("Original failure");
            },
          },
          dispose() {
            throw new Error("Disposal failure");
          },
        };
      }
      return { state: "Unsupported", detail: "Deadline fixture only" };
    },
  });
  expect(
    cancelled && report.rows[0].state === "Failed" &&
      report.rows[0].detail.includes("Scenario deadline exceeded"),
    evidenceMarkdown(report),
  );
  expect(
    report.rows[1].detail === "Original failure",
    evidenceMarkdown(report),
  );
});

Deno.test("conformance report distinguishes exercised, skipped, and failed scenarios", async () => {
  const registration: AdapterRegistration = {
    apiVersion: 1,
    kind: "fixture",
    displayName: "Fixture",
    description: "Probe for the reference driver",
    check(settings) {
      return Promise.resolve({
        status: settings.tool === "absent"
          ? "missing"
          : settings.tool === "unidentified"
          ? "unknown"
          : "present",
      });
    },
    create() {
      throw new Error("Start failure fixture");
    },
  };
  const report = await runAdapterConformance({
    name: "Reference fixture",
    proof: "Conformance proven",
    open(scenario) {
      if (scenario === "probe" || scenario === "lifecycle") {
        return Promise.resolve({
          registration,
          settings: {},
          missingSettings: { tool: "absent" },
          unknownSettings: { tool: "unidentified" },
        });
      }
      if (scenario === "effect-fence") {
        return Promise.resolve({
          state: "Unverified",
          detail: "No fault injection",
        });
      }
      return Promise.resolve({
        state: "Unsupported",
        detail: "Probe fixture only",
      });
    },
  });
  expect(
    report.rows.length === 15 && report.rows[0].state === "Conformance proven",
    "Probe was not classified as proven",
  );
  expect(
    report.rows[1].state === "Failed",
    "Start failure was not classified",
  );
  expect(
    report.rows[6].state === "Unverified",
    "Unverified scenario was not retained",
  );
  expect(
    report.rows[8].state === "Unsupported",
    "Skipped scenario was not retained",
  );
  expect(
    evidenceMarkdown(report).includes("| 1 | probe | Conformance proven |"),
    "The Markdown report lost its scenario result",
  );
});

Deno.test("probe cases the driver does not supply stay unverified", async () => {
  const reference = referenceDriver();
  const report = await runAdapterConformance({
    ...reference,
    async open(scenario, signal) {
      const fixture = await reference.open(scenario, signal);
      if (scenario !== "probe" || "state" in fixture) {
        return { state: "Unsupported", detail: "Probe only" };
      }
      return { ...fixture, unknownSettings: undefined };
    },
  });
  expect(
    report.rows[0].state === "Unverified" &&
      report.rows[0].detail.includes("missing") &&
      report.rows[0].detail.includes("Not supplied: unknown"),
    evidenceMarkdown(report),
  );
  const wrong = await runAdapterConformance({
    ...reference,
    async open(scenario, signal) {
      const fixture = await reference.open(scenario, signal);
      if (scenario !== "probe" || "state" in fixture) {
        return { state: "Unsupported", detail: "Probe only" };
      }
      return { ...fixture, missingSettings: { tool: "unidentified" } };
    },
  });
  expect(
    wrong.rows[0].state === "Failed" &&
      wrong.rows[0].detail.includes("Missing executable was not distinguished"),
    evidenceMarkdown(wrong),
  );
});

Deno.test("undeclared capabilities name the methods behind each reported flag", () => {
  const instance = {
    sessions: { list() {}, get() {} },
    transcripts: { watch() {} },
    turns: { send() {} },
    requests: { list() {}, reply() {} },
  } as unknown as Parameters<typeof undeclaredCapabilities>[0];
  expect(
    undeclaredCapabilities(instance, {
      watchTranscript: true,
      send: true,
      deliveryModes: ["send"],
      abort: false,
      createSession: true,
      requests: true,
      quota: true,
    }).join(",") === "transcripts.unwatch,sessions.create,quota.list",
    "Missing methods were not reported",
  );
  expect(
    undeclaredCapabilities(instance, { send: true, deliveryModes: [] })
      .length === 0,
    "An implemented method was reported",
  );
  expect(
    undeclaredCapabilities({ ...instance, turns: undefined }, {
      deliveryModes: ["queue"],
    }).join(",") === "turns.send",
    "Delivery modes without send were not reported",
  );
});
