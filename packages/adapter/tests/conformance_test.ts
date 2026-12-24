// SPDX-License-Identifier: LGPL-3.0-only
import {
  AdapterError,
  type AdapterEvent,
  type AdapterRegistration,
  type ConformanceDriver,
  type ConformanceScenario,
  type CorrelationID,
  evidenceMarkdown,
  type MessageFact,
  type MessageID,
  type OperationID,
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
  type TurnAdmission,
  type TurnID,
  type WatchID,
  withAdapterEffect,
} from "../mod.ts";
import { undeclaredCapabilities } from "../capability-check.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function rejects(action: () => unknown | Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected rejection");
}

type Mutant =
  | "leaking-stop"
  | "bad-cut-offset"
  | "wedged-recovery"
  | "dishonest-capabilities"
  | "anonymous-callback"
  | "revived-callback";
const referenceCapabilities: SessionCapabilities = {
  sessions: { list: true, get: true, create: true, messages: true },
  transcripts: { watch: true, unwatch: true },
  turns: { send: true, lookup: true, abort: true },
  requests: { list: true, reply: true },
};
const firstPrefix = "First 🐈";
const secondPrefix = "Second 🐕";
const suffix = " done.";

interface ReferenceTurn {
  readonly admission: TurnAdmission & { readonly turnID: TurnID };
  readonly uncertain: boolean;
  revision: number;
  replacementCut: boolean;
  offer?: RequestOffer;
  finish: (outcome?: "completed" | "interrupted") => void;
}

interface ReferenceSession {
  readonly summary: SessionSummary;
  readonly messages: MessageFact[];
  readonly deliveries: Map<CorrelationID, ReferenceTurn["admission"]>;
  readonly closed: Map<RequestID, ReplyReceipt["status"]>;
  watch?: WatchID;
  turn?: ReferenceTurn;
}

function referenceDriver(mutant?: Mutant): ConformanceDriver {
  function open(scenario: ConformanceScenario) {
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
    const registration: AdapterRegistration = {
      apiVersion: 1,
      kind: "reference",
      displayName: "Reference fixture",
      description: "An independent in-memory adapter",
      check(settings) {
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
        function session(id: SessionID, call: ReadCall) {
          active(call);
          const state = sessions.get(id);
          if (!state) throw error("not-found");
          return state;
        }
        function emit(event: AdapterEvent) {
          if (startToken) context.sink.emit(event);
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
          const prefix = text === "second" ? secondPrefix : firstPrefix;
          const part = { id: partID, kind: "text" as const, text: prefix };
          const turn: ReferenceTurn = {
            admission,
            revision: 1,
            replacementCut: false,
            uncertain: loseReceipt,
            finish,
          };
          row.turn = turn;
          row.deliveries.set(correlation, admission);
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
          if (
            text !== "second" &&
            (scenario === "approval" || scenario === "runtime-restart")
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
          } else {
            releases.add(finish);
          }
          return turn;

          function finish(outcome: "completed" | "interrupted" = "completed") {
            if (row.turn !== turn) return;
            releases.delete(finish);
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
            } else if (turn.offer) {
              emit({
                type: "task.ended",
                sessionID,
                taskID,
                status: "interrupted",
              });
            }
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
              capabilities: mutant === "dishonest-capabilities"
                ? { ...referenceCapabilities, quota: { list: true } }
                : referenceCapabilities,
            });
          },
          stop(call) {
            if (call.startToken !== startToken) return Promise.resolve();
            startToken = undefined;
            if (mutant !== "leaking-stop") handle?.close();
            return Promise.resolve();
          },
          sessions: {
            list(_query, call) {
              active(call);
              return Promise.resolve({
                items: [...sessions.values()].map((row) => row.summary),
                authority: "complete",
              });
            },
            get(id, call) {
              active(call);
              return Promise.resolve({
                session: sessions.get(id)?.summary ?? null,
                authority: "live",
              });
            },
            async create(_input, call) {
              active(call);
              return await withAdapterEffect(call, () => {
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
                return Promise.resolve({ session: summary });
              });
            },
            messages(query, call) {
              const row = session(query.sessionID, call);
              return Promise.resolve({
                sessionID: query.sessionID,
                snapshotID: "snapshot",
                historyRevision: "history",
                items: structuredClone(row.messages),
                authority: "complete",
                coverage: "complete",
              });
            },
          },
          transcripts: {
            watch(id, call) {
              const row = session(id, call);
              const watchID = crypto.randomUUID() as WatchID;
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
              const prior = row.deliveries.get(input.correlation);
              if (prior) return prior;
              if (row.turn) throw error("busy");
              return await withAdapterEffect(call, () => {
                writes++;
                const turn = startTurn(row, input.correlation, input.text);
                if (loseReceipt) {
                  loseReceipt = false;
                  throw error("unavailable", "uncertain");
                }
                return Promise.resolve(turn.admission);
              });
            },
            lookup(id, correlation, call) {
              const admission = session(id, call).deliveries.get(correlation);
              return Promise.resolve(
                admission
                  ? { state: "accepted" as const, admission }
                  : { state: "not-accepted" as const },
              );
            },
            async abort(input, call) {
              const row = session(input.sessionID, call);
              const turn = row.turn;
              if (!turn) return { confirmed: false };
              return await withAdapterEffect(call, () => {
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
                return Promise.resolve({ confirmed: true });
              });
            },
          },
          requests: {
            list(id, call) {
              const request = id && session(id, call).turn?.offer;
              return Promise.resolve({
                items: request ? [request] : [],
                authority: "complete",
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
              return await withAdapterEffect(call, () => {
                row.closed.set(input.requestID, "already-resolved");
                emit({
                  type: "request.resolved",
                  sessionID: input.sessionID,
                  requestID: input.requestID,
                  by: "reply",
                });
                turn.offer = undefined;
                turn.finish();
                return Promise.resolve({ status: "accepted" as const });
              });
            },
          },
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
    report.rows.length === 9 &&
      report.rows.every((row) => row.state === "Conformance proven"),
    evidenceMarkdown(report),
  );
});

Deno.test("conformance detects stop leaks, broken cuts, wedged uncertain writes, and dishonest callbacks", async () => {
  const mutants = [
    ["leaking-stop", "lifecycle", "Reference native handle leak"],
    ["dishonest-capabilities", "lifecycle", "quota.list"],
    ["bad-cut-offset", "mid-turn-watch", "wrong UTF-16 offset or revision"],
    ["wedged-recovery", "effect-fence", "busy"],
    ["anonymous-callback", "approval", "does not name its runtime"],
    ["anonymous-callback", "runtime-restart", "does not name its runtime"],
    ["revived-callback", "runtime-restart", "reported as accepted"],
  ] as const;
  for (const [mutant, scenario, detail] of mutants) {
    const report = await runAdapterConformance(referenceDriver(mutant));
    const failed = report.rows.find((row) => row.scenario === scenario);
    expect(
      failed?.state === "Failed" && failed.detail.includes(detail),
      evidenceMarkdown(report),
    );
  }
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

Deno.test("effect fence distinguishes rejected admission from lost confirmation", async () => {
  const signal = new AbortController().signal;
  const before = {
    signal,
    startToken: "start",
    operationID: "op" as OperationID,
  };
  let mutations = 0;
  const mutate = () => {
    mutations++;
    return Promise.reject(new Error("Confirmation lost"));
  };
  const none = await rejects(() =>
    withAdapterEffect({
      ...before,
      beforeEffect: () => Promise.reject(new Error("Fence denied")),
    }, mutate)
  );
  expect(
    none instanceof AdapterError && none.effect === "none" && mutations === 0,
    "Fence did not stop the mutation",
  );
  const uncertain = await rejects(() =>
    withAdapterEffect(
      { ...before, beforeEffect: () => Promise.resolve() },
      mutate,
    )
  );
  expect(
    uncertain instanceof AdapterError && uncertain.effect === "uncertain" &&
      Number(mutations) === 1,
    "Post-effect error was not uncertain",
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
    report.rows.length === 9 && report.rows[0].state === "Conformance proven",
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

Deno.test("undeclared capabilities name flagged methods the instance lacks", () => {
  const instance = {
    sessions: { list() {}, get() {} },
    turns: { send() {} },
  } as unknown as Parameters<typeof undeclaredCapabilities>[0];
  expect(
    undeclaredCapabilities(instance, {
      sessions: { list: true, get: false, create: true },
      turns: { send: true },
      quota: { list: true },
    }).join(",") === "sessions.create,quota.list",
    "Missing methods were not reported",
  );
  expect(
    undeclaredCapabilities(instance, { sessions: { list: true } }).length ===
      0,
    "An implemented method was reported",
  );
});
