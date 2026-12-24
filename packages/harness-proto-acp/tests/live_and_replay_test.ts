// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { parseJsonRecord } from "@otk/json";
import {
  type AdapterContext,
  AdapterError,
  type AdapterEvent,
  type AdapterHookHost,
  type AdapterRegistration,
  type ConformanceFixture,
  type ConformanceScenario,
  type CorrelationID,
  createAdapterReducer,
  createStartScope,
  type EventEnvelope,
  evidenceMarkdown,
  type MessageFact,
  type OperationID,
  type RequestCapability,
  type RequestID,
  type RequestOffer,
  runAdapterConformance,
  type SessionID,
  transcriptMessages,
  type TurnID,
  type WorkspaceRef,
} from "@otk/adapter";
import {
  createLocalHost,
  type LocalHost,
  type PipedProcess,
  type RunInput,
} from "@otk/harness-local";
import { recordingHooks } from "../../../tests/support/hook-host.ts";
import {
  bounded,
  resources,
  tempDir,
  withResources,
} from "../../../tests/support/resources.ts";
import { createAntigravityPrototype } from "../mod.ts";
import {
  acceptedReceipt,
  acceptsOptionValue,
  activeOptionsOf,
  appliedOptions,
  approvalOffer,
  approvalOutcome,
  endedStatus,
  optionsOf,
  verdictOutcome,
} from "../adapter.ts";
import { allowOnceOption } from "../hooks.ts";
import { promptBlocks } from "../prompt.ts";
import { unlessAborted } from "../rpc.ts";

type ReplyInput = Parameters<RequestCapability["reply"]>[0];

const liveBinary = Deno.env.get("OTK_TEST_PROTO_ACP");

type RegressionScenario =
  | "abort-fence"
  | "blocked-cancel"
  | "reshaped-replay"
  | "streaming-write-loss"
  | "stray-frames"
  | "resume-failure"
  | "stale-list"
  | "option-failure";

/** Sees each frame before the peer does; a promise holds the write back. */
type WriteHook = (frame: Record<string, unknown>) => void | Promise<void>;

function childTransport(
  host: LocalHost,
  writeHook?: WriteHook,
) {
  const processes = new Set<PipedProcess>();
  const methods: string[] = [];
  const responses: Record<string, unknown>[] = [];
  let armedFault: { readonly whileStreaming?: Promise<void> } | undefined;
  let admittedBeforeFault = false;
  let duringSessionList: (() => Promise<void>) | undefined;

  const wrapped: LocalHost = {
    ...host,
    process: {
      ...host.process,
      async pipe(input, signal) {
        const process = await host.process.pipe(input, signal);
        processes.add(process);
        const remove = () => processes.delete(process);
        void process.exited.then(remove, remove);
        const writer = process.stdin.getWriter();
        let promptReceipt:
          | { id: unknown; complete: PromiseWithResolvers<void> }
          | undefined;
        let heldList:
          | { id: unknown; change: () => Promise<void> }
          | undefined;
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        let tail = "";
        const stdout = process.stdout.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(bytes, controller) {
              const lines = (tail + decoder.decode(bytes, { stream: true }))
                .split("\n");
              tail = lines.pop()!;
              for (const line of lines) {
                const deliver = () =>
                  controller.enqueue(encoder.encode(`${line}\n`));
                const receipt = promptReceipt;
                const frame = parseJsonRecord(line);
                if (heldList && frame.id === heldList.id) {
                  // Later lines overtake this answer until the change is done.
                  void heldList.change().then(
                    deliver,
                    (error) => controller.error(error),
                  );
                  heldList = undefined;
                } else deliver();
                if (receipt && frame.id === receipt.id && "result" in frame) {
                  promptReceipt = undefined;
                  queueMicrotask(receipt.complete.resolve);
                }
              }
            },
            flush(controller) {
              if (tail) controller.enqueue(encoder.encode(tail));
            },
          }),
        );
        const stdin = new WritableStream<Uint8Array>({
          async write(bytes) {
            const frame = parseJsonRecord(new TextDecoder().decode(bytes));
            await writeHook?.(frame);
            if (frame.method === "session/list" && duringSessionList) {
              heldList = { id: frame.id, change: duringSessionList };
              duringSessionList = undefined;
            }
            let lost: Promise<void> | undefined;
            if (frame.method === "session/prompt" && armedFault) {
              const { whileStreaming } = armedFault;
              armedFault = undefined;
              const complete = Promise.withResolvers<void>();
              promptReceipt = { id: frame.id, complete };
              lost = whileStreaming
                ? Promise.race([
                  whileStreaming,
                  complete.promise.then(() => {
                    throw new Error(
                      "Fixture prompt finished before write loss",
                    );
                  }),
                ])
                : complete.promise;
              void lost.catch(() => {});
            }
            await writer.write(bytes);
            if (typeof frame.method === "string") methods.push(frame.method);
            else if ("result" in frame) responses.push(frame);
            if (lost) {
              await lost;
              admittedBeforeFault = true;
              throw new Error(
                "Fixture lost successful stdio write confirmation",
              );
            }
          },
        });
        let closing: Promise<void> | undefined;
        return {
          ...process,
          stdout,
          stdin,
          close() {
            return closing ??= process.close().finally(() => {
              promptReceipt?.complete.reject(
                new Error("Fixture pipe closed before receipt"),
              );
              writer.releaseLock();
            });
          },
        };
      },
    },
  };
  return {
    host: wrapped,
    methods,
    responses,
    arm(whileStreaming?: Promise<void>) {
      armedFault = { whileStreaming };
    },
    duringSessionList(change: () => Promise<void>) {
      duringSessionList = change;
    },
    async crash() {
      assertEquals(processes.size, 1, "Expected just one owned native peer");
      await [...processes][0].signal("KILL");
    },
    assertClean(scenario: ConformanceScenario | RegressionScenario) {
      assertEquals(processes.size, 0, "Native fixture process still running");
      if (scenario === "effect-fence") {
        assert(admittedBeforeFault, "Fault preceded the native write");
      }
      if (scenario === "runtime-restart") {
        assert(
          methods.includes("session/cancel"),
          "Old peer never received cancellation",
        );
      }
    },
  };
}

/** How often the fixture peer appended to a file. */
async function written(path: string): Promise<number> {
  return (await Deno.stat(path).catch(() => ({ size: 0 }))).size;
}

/** Waits until the fixture peer has finished and saved a turn. */
async function savedTurn(home: string, id: SessionID) {
  const path = `${home}/${id}.session.json`;
  let updates: unknown;
  while (!Array.isArray(updates) || !updates.length) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    // The peer may be writing the file.
    ({ updates } = await Deno.readTextFile(path).then(JSON.parse).catch(
      () => ({}),
    ));
  }
}

async function fixture(
  scenario: ConformanceScenario | RegressionScenario,
  writeHook?: WriteHook,
) {
  const root = await tempDir("acp-prototype-");
  const releasePath = `${root}/release`;
  const transport = childTransport(await createLocalHost(root), writeHook);
  const settings: AdapterContext["settings"] = {
    binary: Deno.execPath(),
    args: [
      "run",
      "--quiet",
      `--allow-read=${root}`,
      `--allow-write=${root}`,
      "--allow-env=HOME",
      new URL("./peer.ts", import.meta.url).pathname,
      scenario,
      releasePath,
    ],
    cwd: root,
    abortWatchdogMs: scenario === "backpressure" ? 2000 : 160,
  };
  return {
    registration: createAntigravityPrototype({
      host: () => Promise.resolve(transport.host),
    }),
    methods: transport.methods,
    responses: transport.responses,
    settings,
    missingSettings: { ...settings, binary: `${root}/missing-agy` },
    unknownSettings: { ...settings, binary: "false", args: [] },
    expectedVersion: "0.1.0",
    prompt: `fixture-${scenario}-first`,
    secondPrompt: `fixture-${scenario}-second`,
    finalText: scenario === "backpressure"
      ? `First 🐈${"x".repeat(2500)} done.`
      : "First 🐈 done.",
    secondText: "Second 🐕 done.",
    toolExitCode: 7,
    replyChoice: "once",
    release: () => Deno.writeTextFile(releasePath, ""),
    releaseSecond: () => Deno.writeTextFile(`${releasePath}-second`, ""),
    armAdmissionFault: transport.arm,
    duringSessionList: transport.duringSessionList,
    crash: transport.crash,
    promptWrites: () =>
      transport.methods.filter((method) => method === "session/prompt").length,
    gatedTool: (automation: RequestOffer["automation"]) =>
      `gated ${automation}`,
    toolRuns: () => written(`${releasePath}-runs`),
    savedApprovals: () => written(`${releasePath}-always`),
    approvalReplies: () =>
      transport.responses.filter(({ result }) =>
        parseJsonRecord(parseJsonRecord(result).outcome).outcome === "selected"
      ).length,
    endRequest: (id: SessionID) =>
      Deno.writeTextFile(`${releasePath}-end-${id}`, ""),
    async restart(instance, sessionID, call) {
      const initializations = () =>
        transport.methods.filter((method) => method === "initialize").length;
      const beforeRestart = initializations();
      const result = await instance.turns?.abort?.({ sessionID }, call);
      assert(
        result?.confirmed,
        "Wedge recovery did not confirm the old turn was stopped",
      );
      assertEquals(initializations(), beforeRestart + 1);
    },
    assertClean: () => transport.assertClean(scenario),
  } satisfies ConformanceFixture & {
    readonly methods: readonly string[];
    readonly responses: readonly Record<string, unknown>[];
    releaseSecond(): Promise<void>;
    crash(): Promise<void>;
  };
}

/** One instance and one start of it, owned the way OTK owns them. */
function startOwner(
  registration: AdapterRegistration,
  settings: AdapterContext["settings"],
  instanceID: string,
  listen: Parameters<typeof createStartScope>[0] = () => {},
  highWaterMark?: number,
) {
  const scope = createStartScope(listen, { highWaterMark });
  const instance = registration.create({
    settings,
    instanceID,
    ...scope.channels,
  });
  const binding = scope.begin();
  function call() {
    return {
      startToken: binding.startToken,
      signal: binding.signal,
      operationID: crypto.randomUUID() as OperationID,
      beforeEffect: () => Promise.resolve(),
    };
  }
  let stopped: Promise<void> | undefined;
  return {
    scope,
    binding,
    instance,
    call,
    start: () => instance.start(call()),
    stop: () =>
      stopped ??= (async () => {
        try {
          await instance.stop(call());
        } finally {
          binding.revoke();
        }
      })(),
  };
}

async function reopenedWatch(
  environment: ConformanceFixture,
  id: SessionID,
  messages: readonly MessageFact[],
) {
  const reset = Promise.withResolvers<
    Extract<AdapterEvent, { type: "transcript.reset" }>
  >();
  const owner = startOwner(
    environment.registration,
    environment.settings,
    "replay",
    ({ event }) => {
      if (event.type === "transcript.reset" && event.sessionID === id) {
        reset.resolve(event);
      }
    },
  );
  const { instance } = owner;
  try {
    await owner.start();
    const sessions = await instance.sessions.list(undefined, owner.call());
    assert(
      sessions.items.some((session) => session.id === id),
      "Restart lost the saved session",
    );
    await instance.transcripts?.watch?.(id, owner.call());
    assertEquals(
      (await bounded("saved ACP snapshot", reset.promise)).messages,
      messages,
    );
    const restored = await instance.sessions.get(id, owner.call());
    assert(restored.session);
    assertEquals(restored.authority, "cached");
    assertEquals(restored.session.activity.work, "unknown");
  } finally {
    await owner.stop();
  }
}

Deno.test("Antigravity ACP conformance crosses a real stdio child process", () =>
  withResources("ACP stdio conformance", async () => {
    const report = await runAdapterConformance({
      name: "Antigravity ACP stdio peer",
      proof: "Conformance proven",
      open: (scenario) => fixture(scenario),
    });
    console.info(evidenceMarkdown(report));
    const reportPath = Deno.env.get("OTK_TEST_PROTO_ACP_REPORT");
    if (reportPath) {
      await Deno.writeTextFile(reportPath, evidenceMarkdown(report));
    }
    assertEquals(
      report.rows.map((row) => row.state),
      Array(15).fill("Conformance proven"),
      JSON.stringify(report.rows),
    );
  }));

Deno.test("ACP config options map to session options, active values and accepted values", () => {
  const options = optionsOf({
    configOptions: [
      {
        id: "selected-mode",
        category: "mode",
        name: "Mode",
        currentValue: "plan",
        options: [
          { value: "build", name: "Build" },
          { name: "More", options: [{ value: "plan" }] },
        ],
      },
      { id: "fast", name: "Fast", currentValue: true },
      { id: "broken", currentValue: 3 },
    ],
  });
  assertEquals(options, [
    {
      key: "mode",
      nativeID: "selected-mode",
      label: "Mode",
      kind: "select",
      value: "plan",
      choices: [{ id: "build", label: "Build" }, { id: "plan", label: "plan" }],
    },
    {
      key: "fast",
      nativeID: "fast",
      label: "Fast",
      kind: "boolean",
      value: true,
    },
  ]);
  assertEquals(optionsOf({}), undefined);
  assert(options);
  const [mode, fast] = options;
  assertEquals(
    [
      acceptsOptionValue(mode, "build"),
      acceptsOptionValue(mode, "other"),
      acceptsOptionValue(mode, true),
      acceptsOptionValue(fast, false),
      acceptsOptionValue(fast, "false"),
    ],
    [true, false, false, true, false],
  );
  assertEquals(activeOptionsOf(options), { mode: "plan", fast: true });
  assertEquals(activeOptionsOf([]), undefined);
  assertEquals(appliedOptions(options, { mode: "plan" }), { mode: "plan" });
  assertEquals(appliedOptions(options, {}), {});
});

Deno.test("ACP prompts carry text blocks and refuse every other input", () => {
  const text = (value: string) => ({ kind: "text" as const, text: value });
  assertEquals(promptBlocks({ parts: [text("a"), text("b")] }), {
    blocks: [{ type: "text", text: "a" }, { type: "text", text: "b" }],
  });
  assertEquals(
    promptBlocks({ parts: [text("a")], delivery: "send" }),
    { blocks: [{ type: "text", text: "a" }] },
  );
  for (
    const parts of [
      [text("a"), { kind: "file" as const, path: "/tmp/a" }],
      [{ kind: "image" as const, mime: "image/png", dataBase64: "AA==" }],
    ]
  ) {
    assertEquals(promptBlocks({ parts }), {
      refused: { category: "unsupported", code: "acp-prototype-text-only" },
    });
  }
  for (const delivery of ["queue", "steer", "inject", "future"]) {
    assertEquals(promptBlocks({ parts: [text("a")], delivery }), {
      refused: { category: "unsupported", code: "acp-delivery-mode" },
    });
  }
  assertEquals(promptBlocks({ parts: [] }), {
    refused: { category: "invalid", code: "acp-prompt-is-empty" },
  });
});

Deno.test("ACP delivery evidence reports every incomplete turn as failed", () => {
  assertEquals(
    (["completed", "interrupted", "failed", "refused"] as const).map(
      endedStatus,
    ),
    ["completed", "failed", "failed", "failed"],
  );
});

Deno.test("ACP replay preserves live identities, nested tools, and selected options", () =>
  withResources("ACP replay and options", async () => {
    const environment = await fixture("approval");
    const approval = Promise.withResolvers<
      Extract<AdapterEvent, { type: "request.upsert" }>
    >();
    const turn = Promise.withResolvers<
      Extract<AdapterEvent, { type: "turn.ended" }>
    >();
    const envelopes: EventEnvelope[] = [];
    const owner = startOwner(
      environment.registration,
      environment.settings,
      "replay",
      (envelope) => {
        envelopes.push(envelope);
        if (envelope.event.type === "request.upsert") {
          approval.resolve(envelope.event);
        }
        if (envelope.event.type === "turn.ended") turn.resolve(envelope.event);
      },
    );
    const { instance } = owner;
    try {
      await owner.start();
      assert(
        instance.sessions.create && instance.transcripts?.watch &&
          instance.turns?.send &&
          instance.requests?.reply && instance.options?.set &&
          instance.options.list,
      );
      const { session } = await instance.sessions.create({}, owner.call());
      const selected = { mode: "plan", model: "large", thought_level: "high" };
      assertEquals(
        await instance.options.set({
          sessionID: session.id,
          options: selected,
        }, owner.call()),
        { applied: selected },
      );
      const { options } = await instance.options.list(
        session.id,
        owner.call(),
      );
      assertEquals(activeOptionsOf(options), selected);
      await instance.transcripts.watch(session.id, owner.call());
      await instance.turns.send({
        sessionID: session.id,
        correlation: "replay" as CorrelationID,
        parts: [
          { kind: "text", text: "Exercise a nested tool, " },
          { kind: "text", text: "then reply." },
        ],
      }, owner.call());
      const { request } = await bounded(
        "ACP callback",
        approval.promise,
        12000,
      );
      assertEquals(
        (await instance.requests.reply({
          sessionID: session.id,
          requestID: request.id,
          response: { kind: "approval", choiceID: "once" },
          idempotencyKey: "replay-approval",
        }, owner.call())).status,
        "accepted",
      );
      assertEquals(
        (await bounded("ACP tool turn", turn.promise, 12000)).outcome,
        "completed",
      );
      const cold = await instance.sessions.messages(
        { sessionID: session.id },
        owner.call(),
      );
      assertEquals(cold.authority, "complete");
      assert(
        environment.methods.includes("session/load"),
        "Cold history did not cross an independent peer",
      );
      const reducer = createAdapterReducer(owner.binding.startToken);
      const projection = envelopes.reduce(reducer.reduce, reducer.initial);
      const observed = projection.transcripts.get(session.id);
      assert(observed && !observed.needsRewatch);
      const live = transcriptMessages(observed);
      assertEquals(cold.items, live);
      const parts = live.flatMap((message) => message.parts);
      const child = parts.find((part) =>
        part.kind === "tool" && part.error === "exit code 7"
      );
      assert(child?.kind === "tool" && child.parentPartID);
      assertEquals(child.status, "failed");
      assert(
        parts.some((part) =>
          part.id === child.parentPartID && part.kind === "tool"
        ),
      );
      await owner.stop();
      await reopenedWatch(environment, session.id, live);
    } finally {
      await owner.stop();
      await environment.assertClean?.();
    }
  }));

async function verifySignedOut(
  registration: AdapterRegistration,
  settings: AdapterContext["settings"],
  reason: "native-auth-banner" | "native-auth-required",
) {
  const envelopes: EventEnvelope[] = [];
  const signIn = Promise.withResolvers<void>();
  const owner = startOwner(registration, settings, "signed-out", (envelope) => {
    envelopes.push(envelope);
    const { event } = envelope;
    if (
      event.type === "auth.updated" &&
      event.status.state === "unauthenticated" &&
      event.status.reason === reason
    ) signIn.resolve();
  });
  const { instance } = owner;
  try {
    await owner.start();
    const listed = await instance.sessions.list(undefined, owner.call());
    assertEquals(listed.items, []);
    if (reason === "native-auth-required") {
      assertEquals(listed.authority, "unknown");
      assert(listed.asOf > 0 && listed.asOf <= owner.scope.sink.seq);
    }
    await bounded(reason, signIn.promise, 12000);
    const expected = { state: "unauthenticated" as const, reason };
    assertEquals(await instance.auth?.status?.(owner.call()), expected);
    const reducer = createAdapterReducer(owner.binding.startToken);
    const final = envelopes.reduce(reducer.reduce, reducer.initial);
    assertEquals(
      envelopes.flatMap(({ event }) =>
        event.type === "status" ? [event.state] : []
      ),
      ["connected"],
    );
    assertEquals(final.status?.state, "connected");
    assertEquals(final.auth, expected);
  } finally {
    await owner.stop();
  }
}

Deno.test("ACP stray sign-in banner leaves the peer connected", () =>
  withResources("ACP stray banner", async () => {
    const environment = await fixture("probe");
    await verifySignedOut(
      environment.registration,
      environment.settings,
      "native-auth-banner",
    );
    await environment.assertClean?.();
  }));

function observeNativeReplies(host: LocalHost) {
  const protocolVersions: number[] = [];
  const errorCodes: number[] = [];
  const processes = new Set<PipedProcess>();
  const observed: LocalHost = {
    ...host,
    process: {
      ...host.process,
      async pipe(input, signal) {
        const process = await host.process.pipe(input, signal);
        processes.add(process);
        const remove = () => processes.delete(process);
        void process.exited.then(remove, remove);
        const decoder = new TextDecoder();
        let partial = "";
        const stdout = process.stdout.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              const lines = (partial + decoder.decode(chunk, { stream: true }))
                .split("\n");
              partial = lines.pop()!;
              for (const line of lines) {
                const frame = parseJsonRecord(line);
                if (frame.jsonrpc !== "2.0" || frame.id === undefined) continue;
                const { protocolVersion } = parseJsonRecord(frame.result);
                const { code } = parseJsonRecord(frame.error);
                if (typeof protocolVersion === "number") {
                  protocolVersions.push(protocolVersion);
                }
                if (typeof code === "number") errorCodes.push(code);
              }
              controller.enqueue(chunk);
            },
          }),
        );
        return { ...process, stdout };
      },
    },
  };
  return { host: observed, processes, protocolVersions, errorCodes };
}

Deno.test({
  name: "Antigravity 1.5.25 probes and negotiates ACP protocol version 1",
  ignore: !liveBinary,
  fn: () =>
    withResources("Antigravity native handshake", async () => {
      const root = await tempDir("agy-native-");
      const native = observeNativeReplies(await createLocalHost(root));
      const settings = { binary: liveBinary, cwd: root };
      const probes: RunInput[] = [];
      const probeHost: LocalHost = {
        ...native.host,
        process: {
          ...native.host.process,
          run(input, signal) {
            probes.push(input);
            return native.host.process.run(input, signal);
          },
        },
      };
      const registration = createAntigravityPrototype({
        host: () => Promise.resolve(probeHost),
      });
      assertEquals(
        await registration.check!(settings, AbortSignal.timeout(20000)),
        { status: "present", runtimeVersion: "1.5.25" },
      );
      assertEquals(probes.length, 1);
      assertEquals(probes[0].args, ["--version"]);
      assertEquals(probes[0].envMode, "replace");
      assertEquals(
        probes[0].env?.HOME,
        `${native.host.home}/acp-version-probe`,
      );
      assertEquals(
        probes[0].env?.XDG_CONFIG_HOME,
        `${probes[0].env?.HOME}/config`,
      );
      const phases: string[] = [];
      const owner = startOwner(
        registration,
        settings,
        "initialize",
        ({ event }) => {
          if (event.type === "status") phases.push(event.state);
        },
      );
      try {
        await owner.start();
        assertEquals(native.protocolVersions, [1]);
        assertEquals(native.errorCodes, []);
        assertEquals(phases, ["connected"]);
      } finally {
        await owner.stop();
      }
      assertEquals(native.processes.size, 0);
    }),
});

Deno.test({
  name:
    "Antigravity 1.5.25 answers a call and a stop while nothing consumes its events",
  ignore: !liveBinary,
  fn: () =>
    withResources("Antigravity native backpressure", async () => {
      const root = await tempDir("agy-native-stall-");
      const native = observeNativeReplies(await createLocalHost(root));
      const offered: EventEnvelope[] = [];
      const owner = startOwner(
        createAntigravityPrototype({
          host: () => Promise.resolve(native.host),
        }),
        { binary: liveBinary, cwd: root },
        "stalled",
        (envelope) => {
          offered.push(envelope);
          return new Promise(() => {});
        },
        1,
      );
      try {
        await owner.start();
        const list = await owner.instance.sessions.list(
          undefined,
          owner.call(),
        );
        assertEquals([list.items, list.authority], [[], "unknown"]);
        assertEquals(native.errorCodes, [-32000]);
      } finally {
        await owner.stop();
      }
      assertEquals([offered.length, owner.scope.sink.seq], [1, 1]);
      assertEquals(native.processes.size, 0);
    }),
});

type FixtureName = Parameters<typeof fixture>[0];

async function startObserved(
  scenario: FixtureName,
  writeHook?: WriteHook,
  highWaterMark?: number,
  hooks?: AdapterHookHost,
) {
  const environment = await fixture(scenario, writeHook);
  let deliver: (envelope: EventEnvelope) => void = () => {};
  let stalled: Promise<void> | undefined;
  const scope = createStartScope(
    (envelope) => stalled?.then(() => deliver(envelope)) ?? deliver(envelope),
    { highWaterMark, hooks },
  );
  /** Stops consuming events; the returned function goes on with them. */
  function stall() {
    const gate = Promise.withResolvers<void>();
    stalled = gate.promise;
    return () => {
      stalled = undefined;
      gate.resolve();
    };
  }
  const instance = environment.registration.create({
    settings: environment.settings,
    instanceID: "regression",
    ...scope.channels,
  });
  async function start() {
    const events: AdapterEvent[] = [];
    const envelopes: EventEnvelope[] = [];
    const waiting = new Set<(event: AdapterEvent) => void>();
    const binding = scope.begin();
    deliver = (envelope) => {
      const { event } = envelope;
      envelopes.push(envelope);
      events.push(event);
      for (const receive of waiting) receive(event);
    };
    function call() {
      return {
        startToken: binding.startToken,
        signal: binding.signal,
        operationID: crypto.randomUUID() as OperationID,
        beforeEffect: () => Promise.resolve(),
      };
    }
    const stop = async () => {
      try {
        await instance.stop(call());
      } finally {
        binding.revoke();
      }
    };
    resources().defer("ACP start", stop);
    await instance.start(call());
    async function observe<T extends AdapterEvent["type"]>(
      type: T,
      filter: (event: Extract<AdapterEvent, { type: T }>) => boolean = () =>
        true,
      since = 0,
    ) {
      type Match = Extract<AdapterEvent, { type: T }>;
      const match = (event: AdapterEvent): event is Match =>
        event.type === type && filter(event as Match);
      const prior = events.slice(since).find(match);
      if (prior) return prior;
      const done = Promise.withResolvers<Match>();
      const receive = (event: AdapterEvent) => {
        if (match(event)) done.resolve(event);
      };
      waiting.add(receive);
      try {
        return await bounded(type, done.promise);
      } finally {
        waiting.delete(receive);
      }
    }
    return { scope, binding, call, events, envelopes, observe, stop };
  }
  return { ...environment, instance, start, stall, ...(await start()) };
}

function promptFor(sessionID: SessionID, text: string) {
  return {
    sessionID,
    parts: [{ kind: "text" as const, text }],
    correlation: crypto.randomUUID() as CorrelationID,
  };
}

Deno.test("ACP keeps the first prompt and completes a second after uncertain stdio delivery", () =>
  withResources("ACP lost write receipt", async () => {
    const env = await startObserved("effect-fence");
    const { sessions, turns } = env.instance;
    assert(sessions.create && turns && turns.lookup);
    const { session: { id } } = await sessions.create({}, env.call());
    const first = promptFor(id, "Uncertain first prompt");
    env.armAdmissionFault();
    const uncertain = await assertRejects(
      () => turns.send(first, env.call()),
      AdapterError,
    );
    assertEquals(uncertain.effect, "uncertain");
    const receipt = await turns.lookup(id, first.correlation, env.call());
    assert(receipt.turnID, `Lookup reported ${receipt.status}`);
    assertEquals(
      (await env.observe(
        "turn.ended",
        (event) => event.turnID === receipt.turnID,
      )).outcome,
      "completed",
    );
    await env.observe("runtime.restarted");
    await env.observe("status", (event) => event.state === "connected", 1);
    assertEquals(
      (await sessions.messages({ sessionID: id }, env.call())).items.filter(
        (message) => message.role === "user",
      ).length,
      1,
    );
    const duplicate = await turns.send(first, {
      ...env.call(),
      beforeEffect: () => Promise.reject("duplicate write"),
    });
    assertEquals(duplicate.turnID, receipt.turnID);
    const next = await turns.send(
      promptFor(id, "Replacement prompt"),
      env.call(),
    );
    assertEquals(
      (await env.observe("turn.ended", (event) => event.turnID === next.turnID))
        .outcome,
      "completed",
    );
    assertEquals(
      env.methods.filter((method) => method === "session/prompt").length,
      2,
    );
    await env.stop();
    env.assertClean();
  }));

Deno.test("ACP recycles after losing a write receipt while its admitted turn is streaming", () =>
  withResources("ACP mid-stream write loss", async () => {
    const env = await startObserved("streaming-write-loss");
    const { sessions, turns, transcripts } = env.instance;
    assert(
      sessions.create && turns && turns.lookup && transcripts?.watch,
    );
    const { session: { id } } = await sessions.create({}, env.call());
    await transcripts.watch(id, env.call());
    const first = promptFor(id, "Lose this receipt before the turn ends");
    const loseReceipt = Promise.withResolvers<void>();
    env.armAdmissionFault(loseReceipt.promise);
    const pending = turns.send(first, env.call());
    const failed = assertRejects(() => pending, AdapterError);
    void failed.catch(() => {});
    try {
      const { turn } = await env.observe(
        "turn.started",
        (event) =>
          event.turn.consumedInputs?.includes(first.correlation) ===
            true,
      );
      await env.observe(
        "part.delta",
        (event) => event.sessionID === id && event.text === "First 🐈",
      );
      assert(!env.events.some((event) => event.type === "turn.ended"));
      const interruptedAt = env.events.length;
      loseReceipt.resolve();
      const error = await bounded("write receipt rejection", failed);
      assertEquals(error.effect, "uncertain");
      assert(error.cause instanceof Error);
      assertEquals(
        error.cause.message,
        "Fixture lost successful stdio write confirmation",
      );
      const ended = await env.observe(
        "turn.ended",
        (event) => event.turnID === turn.id,
        interruptedAt,
      );
      assertEquals(ended.outcome, "interrupted");
      assertEquals(ended.consumedInputs, [first.correlation]);
      await env.observe("runtime.restarted", undefined, interruptedAt);
      await env.observe(
        "status",
        (event) => event.state === "connected",
        interruptedAt,
      );
      const recovered = await turns.lookup(id, first.correlation, env.call());
      assertEquals(recovered, { status: "failed", turnID: turn.id });

      const next = await turns.send(
        promptFor(id, "Replacement-second"),
        env.call(),
      );
      await env.observe(
        "part.final",
        (event) =>
          event.sessionID === id && event.part.kind === "text" &&
          event.part.text === env.secondText,
        interruptedAt,
      );
      assertEquals(
        (await env.observe(
          "turn.ended",
          (event) => event.turnID === next.turnID,
        ))
          .outcome,
        "completed",
      );
      assertEquals(env.promptWrites(), 2);
    } finally {
      loseReceipt.resolve();
      await env.release();
      await failed.catch(() => {});
    }
    await env.stop();
    env.assertClean();
  }));

Deno.test("ACP waits end with the work or with the signal, whichever comes first", async () => {
  const abort = new AbortController();
  assertEquals(
    await unlessAborted(Promise.resolve("done"), abort.signal),
    "done",
  );
  const never = new Promise<never>(() => {});
  const waiting = assertRejects(
    () => unlessAborted(never, abort.signal),
    Error,
    "given up",
  );
  abort.abort(new Error("given up"));
  await waiting;
  await assertRejects(
    () => unlessAborted(never, abort.signal),
    Error,
    "given up",
  );
});

Deno.test("ACP calls end with their signal while the peer takes no input", () =>
  withResources("ACP blocked writes", async () => {
    const reached = Promise.withResolvers<void>();
    const blocked = Promise.withResolvers<void>();
    const env = await startObserved("approval", (frame) => {
      if (!("result" in frame)) return;
      reached.resolve();
      return blocked.promise;
    });
    const { sessions, turns, requests } = env.instance;
    assert(sessions.create && turns && requests);
    const { session: { id } } = await sessions.create({}, env.call());
    const { session: other } = await sessions.create({}, env.call());
    await turns.send(promptFor(id, "Approval over a full pipe"), env.call());
    const { request } = await env.observe("request.upsert");
    /** Gives a call up once its write waits; its error says what is known. */
    async function giveUp(
      action: (call: ReturnType<typeof env.call>) => Promise<unknown>,
      waiting = Promise.resolve(),
    ) {
      const abort = new AbortController();
      const failed = assertRejects(
        () => action({ ...env.call(), signal: abort.signal }),
        AdapterError,
      );
      await waiting;
      await new Promise((resolve) => setTimeout(resolve, 0));
      abort.abort();
      return (await bounded("aborted ACP call", failed)).effect;
    }
    try {
      assertEquals(
        await giveUp((call) =>
          requests.reply({
            sessionID: id,
            requestID: request.id,
            idempotencyKey: "blocked",
            response: { kind: "approval", choiceID: "once" },
          }, call), reached.promise),
        "uncertain",
      );
      assertEquals((await env.observe("request.resolved")).by, "lost");
      assertEquals(
        await giveUp((call) => sessions.list(undefined, call)),
        "none",
      );
      assertEquals(
        await giveUp((call) =>
          turns.send(promptFor(other.id, "Never read"), call)
        ),
        "uncertain",
      );
    } finally {
      blocked.resolve();
    }
  }));

Deno.test("ACP replaces a watched transcript by the saved one after losing its peer mid-turn", () =>
  withResources("ACP unsaved turn", async () => {
    const env = await startObserved("streaming-write-loss");
    const { sessions, turns, transcripts } = env.instance;
    assert(sessions.create && turns && transcripts);
    const { session: { id } } = await sessions.create({}, env.call());
    const { watchID } = await transcripts.watch(id, env.call());
    const loseReceipt = Promise.withResolvers<void>();
    env.armAdmissionFault(loseReceipt.promise);
    const lost = assertRejects(
      () => turns.send(promptFor(id, "Never saved"), env.call()),
      AdapterError,
    );
    void lost.catch(() => {});
    try {
      const { turn } = await env.observe("turn.started");
      await env.observe("part.delta");
      const interruptedAt = env.events.length;
      loseReceipt.resolve();
      await lost;
      const { historyRevision } = await env.observe("transcript.invalid");
      const reset = await env.observe(
        "transcript.reset",
        undefined,
        interruptedAt,
      );
      assertEquals([reset.watchID, reset.historyRevision, reset.messages], [
        watchID,
        historyRevision,
        [],
      ]);
      const next = await turns.send(
        promptFor(id, "Replacement-second"),
        env.call(),
      );
      assert(next.turnID !== turn.id, "A new turn reused an ended turn's ID");
      await env.observe("turn.ended", (event) => event.turnID === next.turnID);
      const reducer = createAdapterReducer(env.binding.startToken);
      const live = env.envelopes.reduce(reducer.reduce, reducer.initial)
        .transcripts.get(id);
      const cold = await sessions.messages({ sessionID: id }, env.call());
      assertEquals(cold.items, transcriptMessages(live));
      assertEquals(cold.historyRevision, live?.historyRevision);
      assertEquals(
        cold.items.map((message) => [message.role, message.turnID]),
        [["user", next.turnID], ["assistant", next.turnID]],
      );
    } finally {
      loseReceipt.resolve();
      await env.release();
      await lost.catch(() => {});
    }
    await env.stop();
    env.assertClean();
  }));

Deno.test("ACP only reports a prompt lost after a known pre-write rejection in this start", () =>
  withResources("ACP lookup lifetime", async () => {
    const env = await startObserved("resume-failure");
    const { sessions, turns } = env.instance;
    assert(sessions.create && turns && turns.lookup);
    const { session: { id } } = await sessions.create({}, env.call());
    const denied = promptFor(id, "Denied prompt");
    await assertRejects(
      () =>
        turns.send(denied, {
          ...env.call(),
          beforeEffect: () => Promise.reject("denied"),
        }),
      AdapterError,
    );
    assertEquals(await turns.lookup(id, denied.correlation, env.call()), {
      status: "lost",
    });
    const original = promptFor(id, "Original prompt");
    const admission = await turns.send(original, env.call());
    await env.observe(
      "turn.ended",
      (event) => event.turnID === admission.turnID,
    );
    await env.stop();
    const reopened = await env.start();
    const restored = await sessions.get(id, reopened.call());
    assert(restored.session);
    assertEquals(restored.authority, "unknown");
    assertEquals(restored.session.activity.work, "unknown");
    assertEquals(
      await turns.lookup(id, original.correlation, reopened.call()),
      { status: "unknown" },
    );
    assertEquals(await turns.lookup(id, denied.correlation, reopened.call()), {
      status: "unknown",
    });
    const missing = promptFor(id, "Resume must fail");
    const error = await assertRejects(
      () => turns.send(missing, reopened.call()),
      AdapterError,
    );
    assertEquals(error.effect, "none");
    assertEquals(await turns.lookup(id, missing.correlation, reopened.call()), {
      status: "lost",
    });
    assertEquals(
      env.methods.filter((method) => method === "session/prompt").length,
      1,
    );
    assert(!reopened.events.some((event) => event.type === "turn.started"));
  }));

Deno.test("ACP abort suspended at its fence cannot cancel a replacement turn", () =>
  withResources("ACP abort fence", async () => {
    const env = await startObserved("abort-fence");
    const { sessions, turns, transcripts } = env.instance;
    assert(sessions.create && turns && turns.abort && transcripts?.watch);
    const { session: { id } } = await sessions.create({}, env.call());
    await transcripts.watch(id, env.call());
    const a = await turns.send(promptFor(id, "Held first"), env.call());
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const abort = turns.abort({ sessionID: id, turnID: a.turnID }, {
      ...env.call(),
      beforeEffect: () => {
        waiting.resolve();
        return resume.promise;
      },
    });
    try {
      await bounded("ACP abort fence", waiting.promise);
      await env.release();
      await env.observe("turn.ended", (event) => event.turnID === a.turnID);
      const b = await turns.send(promptFor(id, "Held-second"), env.call());
      assert(b.turnID);
      resume.resolve();
      assertEquals(await abort, { confirmed: false });
      assert(!env.methods.includes("session/cancel"));
      assertEquals(
        (await sessions.get(id, env.call())).session?.activity.activeTurnIDs,
        [b.turnID],
      );
      await env.releaseSecond();
      assertEquals(
        (await env.observe("turn.ended", (event) => event.turnID === b.turnID))
          .outcome,
        "completed",
      );
    } finally {
      resume.resolve();
      await abort.catch(() => {});
    }
  }));

Deno.test("ACP watchdog recycles a native peer that stopped reading stdin", () =>
  withResources("ACP blocked cancel write", async () => {
    const blocked = Promise.withResolvers<void>();
    const env = await startObserved("blocked-cancel", (frame) => {
      if (frame.method === "session/list") blocked.resolve();
    });
    const { sessions, turns, transcripts } = env.instance;
    assert(sessions.create && turns && turns.abort && transcripts?.watch);
    const { session: { id } } = await sessions.create({}, env.call());
    await transcripts.watch(id, env.call());
    const a = await turns.send(
      promptFor(id, "Stop reading after this prompt"),
      env.call(),
    );
    await env.observe("part.delta");
    const fillingPipe = sessions.list({
      workspace: "a".repeat(2 * 1024 * 1024) as WorkspaceRef,
    }, env.call());
    void fillingPipe.catch(() => {});
    await bounded("ACP backpressure write", blocked.promise);
    assertEquals(
      await bounded(
        "ACP cancel despite backpressure",
        turns.abort({ sessionID: id, turnID: a.turnID }, env.call()),
      ),
      { confirmed: true, remainingQueued: [] },
    );
    assertEquals(
      (await env.observe("turn.ended", (event) => event.turnID === a.turnID))
        .outcome,
      "interrupted",
    );
    await env.observe("runtime.restarted");
    assert(
      !env.methods.includes("session/cancel"),
      "Fixture allowed the old peer to consume cancel",
    );
    await assertRejects(() => fillingPipe, AdapterError);
    const b = await turns.send(promptFor(id, "Replacement-second"), env.call());
    assertEquals(
      (await env.observe("turn.ended", (event) => event.turnID === b.turnID))
        .outcome,
      "completed",
    );
  }));

Deno.test("ACP replay normalizes coalesced text and final-only tool updates", () =>
  withResources("ACP reshaped replay", async () => {
    const env = await startObserved("reshaped-replay");
    const { sessions, turns, transcripts } = env.instance;
    assert(sessions.create && turns?.send && transcripts?.watch);
    const { session: { id } } = await sessions.create({}, env.call());
    await transcripts.watch(id, env.call());
    const turn = await turns.send(
      promptFor(id, "Coalesced replay fixture"),
      env.call(),
    );
    await env.observe("turn.ended", (event) => event.turnID === turn.turnID);
    const reducer = createAdapterReducer(env.binding.startToken);
    const live = transcriptMessages(
      env.envelopes.reduce(reducer.reduce, reducer.initial).transcripts.get(id),
    );
    const cold = (await sessions.messages({ sessionID: id }, env.call())).items;
    assertEquals(cold, live);
    const parts = cold.find((message) => message.role === "assistant")?.parts;
    assert(parts);
    assertEquals(parts.map((part) => part.kind), ["text", "tool", "text"]);
    const [before, tool, after] = parts;
    assert(
      before.kind === "text" && tool.kind === "tool" && after.kind === "text",
    );
    assertEquals([before.text, after.text], ["First 🐈 in chunks", " done."]);
    assertEquals(tool.error, "exit code 7");
    assertEquals(tool.status, "failed");
  }));

Deno.test("ACP stray lines leave the native peer connected for a real turn", () =>
  withResources("ACP stray lines", async () => {
    const env = await startObserved("stray-frames");
    const { sessions, turns } = env.instance;
    assert(sessions.create && turns?.send);
    const { session: { id } } = await sessions.create({}, env.call());
    const admission = await turns.send(
      promptFor(id, "Prompt after stray frames"),
      env.call(),
    );
    assertEquals(
      (await env.observe(
        "turn.ended",
        (event) => event.turnID === admission.turnID,
      )).outcome,
      "completed",
    );
    assertEquals(
      env.methods.filter((method) => method === "initialize").length,
      1,
    );
  }));

Deno.test("ACP answers an approval while nothing consumes its events", () =>
  withResources("ACP reply under backpressure", async () => {
    const env = await startObserved("approval", undefined, 1);
    const { sessions, turns, requests } = env.instance;
    assert(sessions.create && turns && requests);
    const { session: { id } } = await sessions.create({}, env.call());
    await turns.send(promptFor(id, "Approve under load"), env.call());
    const { request } = await env.observe("request.upsert");
    const since = env.events.length;
    const resume = env.stall();
    try {
      await sessions.create({}, env.call());
      assertEquals(
        await requests.reply({
          sessionID: id,
          requestID: request.id,
          idempotencyKey: "loaded",
          response: { kind: "approval", choiceID: "once" },
        }, env.call()),
        { status: "accepted" },
      );
      await savedTurn(`${env.settings.cwd}/acp-regression`, id);
      const { session } = await sessions.get(id, env.call());
      assertEquals(
        session?.activity.work,
        "active",
        "The adapter kept reading its peer",
      );
      assertEquals(
        (await sessions.list(undefined, env.call())).items.length,
        2,
      );
      assertEquals(env.scope.sink.seq - env.events.length, 1);
      assertEquals(env.events.length, since);
    } finally {
      resume();
    }
    assertEquals((await env.observe("turn.ended")).outcome, "completed");
    assertEquals(
      env.events.slice(since).map((event) => event.type),
      ["session.upsert", "request.resolved", "task.ended", "turn.ended"],
    );
  }));

Deno.test("ACP serializes approval replies and signals cancellation of open offers and tools", () =>
  withResources("ACP approval ownership", async () => {
    const env = await startObserved("approval");
    const { sessions, turns, requests } = env.instance;
    assert(
      sessions.create && turns && turns.abort && requests?.reply &&
        requests.list,
    );
    const { session: { id } } = await sessions.create({}, env.call());
    const turn = await turns.send(
      promptFor(id, "Approval that will be cancelled"),
      env.call(),
    );
    const { request } = await env.observe("request.upsert");
    const input: ReplyInput = {
      sessionID: id,
      requestID: request.id,
      idempotencyKey: "first",
      response: { kind: "approval", choiceID: "once" },
    };
    const waiting = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const reply = requests.reply(input, {
      ...env.call(),
      beforeEffect: () => {
        waiting.resolve();
        return resume.promise;
      },
    });
    void reply.catch(() => {});
    try {
      await bounded("ACP reply fence", waiting.promise);
      const second = await assertRejects(
        () =>
          requests.reply({ ...input, idempotencyKey: "second" }, env.call()),
        AdapterError,
      );
      assertEquals([second.category, second.effect], ["busy", "none"]);
      assertEquals(
        await turns.abort({ sessionID: id, turnID: turn.turnID }, env.call()),
        { confirmed: true, remainingQueued: [] },
      );
      assertEquals((await env.observe("request.resolved")).by, "cancelled");
      assertEquals((await env.observe("task.ended")).status, "interrupted");
      assertEquals((await requests.list(id, env.call())).items, []);
      resume.resolve();
      assertEquals(await reply, { status: "already-resolved" });
      assertEquals(env.responses.map((frame) => frame.result), [{
        outcome: { outcome: "cancelled" },
      }]);
    } finally {
      resume.resolve();
    }
  }));

Deno.test("ACP shows the approval of a crashed peer as expired and refuses a late reply", () =>
  withResources("ACP expired approval", async () => {
    const env = await startObserved("approval");
    const { sessions, turns, requests } = env.instance;
    assert(sessions.create && turns?.send && requests?.reply && requests.list);
    const { session: { id } } = await sessions.create({}, env.call());
    await turns.send(promptFor(id, "Approval of a peer that dies"), env.call());
    const { request } = await env.observe("request.upsert");
    const { task } = await env.observe("task.upsert");
    assertEquals([task.title, task.runtimeID], [
      "Fixture shell",
      request.runtimeID,
    ]);
    await env.crash();
    const restart = await env.observe("runtime.restarted");
    assertEquals(restart.previousRuntimeID, request.runtimeID);
    await env.observe(
      "status",
      (event) => event.state === "connected",
      env.events.indexOf(restart),
    );
    assertEquals((await requests.list(id, env.call())).items, []);
    const reply: ReplyInput = {
      sessionID: id,
      requestID: request.id,
      idempotencyKey: "late",
      response: { kind: "approval", choiceID: "once" },
    };
    assertEquals(await requests.reply(reply, env.call()), {
      status: "expired",
    });
    const elsewhere = await assertRejects(
      () =>
        requests.reply(
          { ...reply, sessionID: "other" as SessionID },
          env.call(),
        ),
      AdapterError,
    );
    assertEquals([elsewhere.category, elsewhere.effect], ["gone", "none"]);
    assertEquals(env.responses, []);
    const reducer = createAdapterReducer(env.binding.startToken);
    const state = env.envelopes.reduce(reducer.reduce, reducer.initial);
    assertEquals(state.requests.get(id)?.size, 0);
    assertEquals(state.resolvedRequests.get(id)?.get(request.id), {
      request,
      by: "expired",
      reason: undefined,
    });
    assertEquals(state.tasks.get(id)?.get(task.id)?.status, "interrupted");
  }));

Deno.test("ACP permission requests map to approvals with an honest receipt", () => {
  const owner = {
    id: "offer" as RequestID,
    sessionID: "session" as SessionID,
    turnID: "turn" as TurnID,
    runtimeID: "runtime",
  };
  const offer = approvalOffer({
    toolCall: {
      title: "Run tests",
      kind: "execute",
      rawInput: { command: "test" },
    },
    options: [
      { optionId: "1", name: "Allow", kind: "allow_once" },
      { optionId: "2", name: "Always allow", kind: "allow_always" },
      { optionId: "3", kind: "future_kind" },
      { name: "No identifier" },
    ],
  }, owner);
  assertEquals(offer, {
    ...owner,
    kind: "approval",
    title: "Run tests",
    action: "execute",
    detail: { command: "test" },
    choices: [
      { id: "1", label: "Allow", scope: "once" },
      { id: "2", label: "Always allow", scope: "always" },
      { id: "3", label: "3", scope: undefined },
    ],
    automation: "allowed",
    lifetime: "callback",
  });
  assertEquals(
    approvalOffer({ toolCall: { toolCallId: "interaction_1" } }, owner)
      .automation,
    "human-only",
    "A question to the user was left to automation",
  );
  const bare = approvalOffer({}, owner);
  assertEquals([bare.title, bare.action, bare.choices], ["Tool", "other", []]);
  assertEquals(
    approvalOutcome(offer, { kind: "approval", choiceID: "2" }),
    { outcome: "selected", optionId: "2" },
  );
  assertEquals(approvalOutcome(offer, { kind: "dismiss" }), {
    outcome: "cancelled",
  });
  assertEquals(
    approvalOutcome(offer, { kind: "approval", choiceID: "4" }),
    undefined,
  );
  assertEquals(
    approvalOutcome(offer, { kind: "question", answers: {} }),
    undefined,
  );
  assertEquals(acceptedReceipt({ kind: "approval", choiceID: "1" }), {
    status: "accepted",
  });
  for (
    const response of [
      { kind: "approval", choiceID: "1", note: "Be careful" },
      { kind: "dismiss", reason: "Not now" },
    ] as const
  ) {
    assertEquals(acceptedReceipt(response), {
      status: "accepted",
      reason: "acp-reply-text-not-delivered",
    });
  }
});

Deno.test("ACP fences stale session inventory and preserves partial option effects", () =>
  withResources("ACP stale inventory and partial effects", async () => {
    const stale = await startObserved("stale-list");
    const { sessions, turns: staleTurns } = stale.instance;
    assert(sessions.create && staleTurns?.send && staleTurns.lookup);
    const { session: { id } } = await sessions.create({}, stale.call());
    const page = await sessions.list(undefined, stale.call());
    assertEquals(
      page.items.find((item) => item.id === id)?.title,
      "Newer streamed title",
    );
    assert(
      page.asOf <
        stale.events.findIndex((event) =>
            event.type === "session.upsert" &&
            event.session.title === "Newer streamed title"
          ) + 1,
      "The list claims to cover a title that arrived while it was read",
    );
    assertEquals(page.authority, "partial");
    const { workspace } = page.items[0];
    const directory = await sessions.list({ workspace }, stale.call());
    assertEquals(directory.authority, "complete");
    const lastPage = await sessions.list(
      { workspace, cursor: "last" },
      stale.call(),
    );
    assertEquals(lastPage.authority, "partial");
    const fenced = promptFor(id, "Stale peer frames cannot admit this turn");
    await assertRejects(() =>
      staleTurns.send(fenced, {
        ...stale.call(),
        async beforeEffect() {
          await sessions.list(undefined, stale.call());
          throw new Error("Fixture rejects the prompt before the write");
        },
      }), AdapterError);
    assertEquals(
      await staleTurns.lookup(id, fenced.correlation, stale.call()),
      { status: "lost" },
    );
    assert(!stale.events.some((event) => event.type === "turn.started"));
    assert(!stale.methods.includes("session/prompt"));
    await stale.stop();
    let fault = false;
    const env = await startObserved("option-failure", (frame) => {
      if (
        fault && parseJsonRecord(frame.params).configId === "selected-model"
      ) throw new Error("Lost option write");
    });
    const options = env.instance.options;
    const turns = env.instance.turns;
    assert(
      env.instance.sessions.create && options?.set &&
        turns?.send,
    );
    const { session: { id: target } } = await env.instance.sessions.create(
      {},
      env.call(),
    );
    const values = { mode: "plan", model: "large" };
    const applied = await assertRejects(
      () => options.set!({ sessionID: target, options: values }, env.call()),
      AdapterError,
    );
    assertEquals(applied.effect, "applied");
    assertEquals(
      (await options.list(target, env.call())).options.find((option) =>
        option.key === "mode"
      )?.value,
      "plan",
    );
    for (
      const action of [
        async () =>
          await env.instance.sessions.create!(
            { options: { mode: "plan" } },
            env.call(),
          ),
        () =>
          turns.send({
            ...promptFor(target, "Options not supported"),
            options: { mode: "plan" },
          }, env.call()),
        () =>
          turns.send({
            ...promptFor(target, "Read the file"),
            parts: [
              { kind: "text", text: "Read the file" },
              { kind: "file", path: "/fixture" },
            ],
          }, env.call()),
        () =>
          turns.send({
            ...promptFor(target, "Wait your turn"),
            delivery: "queue",
          }, env.call()),
      ]
    ) {
      const rejected = await assertRejects(action, AdapterError);
      assertEquals([rejected.category, rejected.effect], [
        "unsupported",
        "none",
      ]);
    }
    assertEquals(env.promptWrites(), 0);
    fault = true;
    const uncertain = await assertRejects(
      () => options.set!({ sessionID: target, options: values }, env.call()),
      AdapterError,
    );
    assertEquals(uncertain.effect, "uncertain");
  }));

Deno.test({
  name:
    "Antigravity 1.5.25 reports native -32000 as unauthenticated while staying connected",
  ignore: !liveBinary,
  fn: () =>
    withResources("Antigravity native auth-required", async () => {
      const root = await tempDir("agy-native-auth-");
      const native = observeNativeReplies(await createLocalHost(root));
      await verifySignedOut(
        createAntigravityPrototype({
          host: () => Promise.resolve(native.host),
        }),
        { binary: liveBinary, cwd: root },
        "native-auth-required",
      );
      assertEquals(native.errorCodes, [-32000]);
      assertEquals(native.processes.size, 0);
    }),
});

Deno.test("ACP hook decisions pick only options that count once", () => {
  const options = (...kinds: string[]) => ({
    options: kinds.map((kind, index) => ({ optionId: `${index}`, kind })),
  });
  assertEquals(
    [
      allowOnceOption(options("allow_always", "reject_once", "allow_once")),
      allowOnceOption(options("allow_always", "reject_once")),
      allowOnceOption(options("allow_once", "allow_once")),
      allowOnceOption({}),
    ],
    ["2", undefined, undefined, undefined],
  );
  const deny = { action: "deny", reason: "No" } as const;
  assertEquals(
    [
      verdictOutcome(options("reject_always", "reject_once"), deny),
      verdictOutcome(options("allow_once", "reject_always"), deny),
      verdictOutcome(options("allow_once"), { action: "allow", choiceID: "0" }),
    ],
    [
      { outcome: "selected", optionId: "1" },
      { outcome: "cancelled" },
      { outcome: "selected", optionId: "0" },
    ],
  );
});

const approvalHook = "approval.before";

/** A session whose approvals the test decides through the hook. */
async function startHooked(
  onError: "fail-open" | "fail-closed" = "fail-closed",
  highWaterMark?: number,
) {
  const hooks = recordingHooks(approvalHook);
  const env = await startObserved(
    "hook-approval",
    undefined,
    highWaterMark,
    hooks.host,
  );
  const { instance, call } = env;
  assert(instance.hooks?.configure && instance.sessions.create);
  const observed = ["session.start", "tool.before", "tool.after", "turn.stop"];
  const subscribe = () =>
    instance.hooks!.configure!(
      [approvalHook, ...observed].map((hook) => ({
        hook,
        policy: { timeoutMs: 20000, onError },
      })),
      env.call(),
    );
  await subscribe();
  const { session: { id } } = await instance.sessions.create({}, call());
  const send = (kind = "allowed", using = env) =>
    instance.turns!.send(promptFor(id, `gated ${kind}`), using.call());
  return { ...env, hooks, id, send, subscribe };
}

Deno.test("ACP hooks report the native facts of a session, a tool and a turn", () =>
  withResources("ACP observed hooks", async () => {
    const env = await startHooked();
    const { hooks, id } = env;
    const { turnID } = await env.send();
    const { invocation, answer } = await hooks.question(approvalHook);
    const { callID, requestID, ...asked } = invocation.payload;
    assertEquals([typeof callID, typeof requestID], ["string", "string"]);
    assertEquals({ ...asked, choices: undefined }, {
      title: "Gated tool",
      action: "execute",
      automation: "allowed",
      detail: { command: "gated command" },
      tool: "Gated tool",
      choices: undefined,
    });
    answer({ action: "allow", reason: "Known" });
    assertEquals(
      (await env.observe("request.resolved")).reason,
      "Allowed: Known",
    );
    await env.observe("turn.ended");
    const tool = {
      tool: "Gated tool",
      callID,
      input: { command: "gated command" },
    };
    const about = { startToken: env.binding.startToken, sessionID: id };
    assertEquals(
      hooks.questions.filter(({ invocation }) =>
        invocation.hook !== approvalHook
      ).map(({ invocation }) => invocation),
      [
        {
          ...about,
          hook: "session.start",
          payload: { origin: "new" },
        },
        { ...about, hook: "tool.before", turnID, payload: tool },
        {
          ...about,
          hook: "tool.after",
          turnID,
          payload: { ...tool, status: "completed", output: "Gated output" },
        },
        {
          ...about,
          hook: "turn.stop",
          turnID,
          stopHookActive: false,
          payload: { outcome: "completed" },
        },
      ],
    );
    assertEquals(env.responses.map(({ result }) => result), [{
      outcome: { outcome: "selected", optionId: "once" },
    }]);
  }));

Deno.test("ACP follows onError when no option allows a request just once", () =>
  withResources("ACP unanswerable approval", async () => {
    const closed = await startHooked("fail-closed");
    await closed.send("unanswerable");
    (await closed.hooks.question(approvalHook)).answer({ action: "allow" });
    const resolved = await closed.observe("request.resolved");
    assertEquals(resolved.by, "hook");
    assert(resolved.reason?.startsWith("Denied"));
    await closed.observe("turn.ended");
    assertEquals(closed.responses.map(({ result }) => result), [{
      outcome: { outcome: "cancelled" },
    }]);

    const open = await startHooked("fail-open");
    await open.send("unanswerable");
    (await open.hooks.question(approvalHook)).answer({ action: "allow" });
    const { request } = await open.observe("request.upsert");
    assert(request.kind === "approval");
    assertEquals(request.choices.map(({ id }) => id), ["later"]);
    assertEquals(open.responses, []);
    assertEquals([await closed.toolRuns(), await open.toolRuns()], [0, 0]);
  }));

Deno.test("ACP answers an aborted request once, as cancelled, while its hook is open", () =>
  withResources("ACP abort with an open hook", async () => {
    const env = await startHooked();
    const { turnID } = await env.send();
    const { signal, answer } = await env.hooks.question(approvalHook);
    assertEquals(
      await env.instance.turns!.abort!(
        { sessionID: env.id, turnID },
        env.call(),
      ),
      { confirmed: true, remainingQueued: [] },
    );
    assert(signal.aborted);
    answer({ action: "allow" });
    assertEquals((await env.observe("request.resolved")).by, "cancelled");
    await env.instance.sessions.list(undefined, env.call());
    assertEquals(env.responses.map(({ result }) => result), [{
      outcome: { outcome: "cancelled" },
    }]);
    assertEquals(await env.toolRuns(), 0);
  }));

Deno.test("ACP expires a request whose peer dies while its hook is open, and stays quiet about the session", () =>
  withResources("ACP crash with an open hook", async () => {
    const env = await startHooked();
    const { hooks, events, id } = env;
    await env.send();
    const { signal, answer, invocation } = await hooks.question(approvalHook);
    await env.crash();
    const resolved = await env.observe("request.resolved");
    assertEquals(
      [resolved.requestID, resolved.by],
      [invocation.payload.requestID as RequestID, "expired"],
    );
    const restarted = await env.observe("runtime.restarted");
    await env.observe(
      "status",
      (event) => event.state === "connected",
      events.indexOf(restarted),
    );
    assert(signal.aborted);
    answer({ action: "allow" });
    assertEquals([env.responses, await env.toolRuns()], [[], 0]);
    assertEquals(
      (await hooks.question("turn.stop")).invocation.payload,
      { outcome: "interrupted" },
    );
    await env.send();
    (await hooks.question(approvalHook, 1)).answer({ action: "allow" });
    await env.observe("turn.ended", (event) => event.outcome === "completed");
    assertEquals(await env.toolRuns(), 1);
    assertEquals(
      hooks.named("session.start").map(({ invocation }) =>
        invocation.sessionID
      ),
      [id],
      "A session was announced again after a reconnect",
    );
  }));

Deno.test("ACP announces a saved session when a later start resumes it, and starts without subscriptions", () =>
  withResources("ACP resumed session hooks", async () => {
    const env = await startHooked();
    const { hooks, instance, id } = env;
    await env.send();
    (await hooks.question(approvalHook)).answer({ action: "allow" });
    await env.observe("turn.ended");
    await env.stop();
    const later = await env.start();
    const count = hooks.questions.length;
    await instance.sessions.list(undefined, later.call());
    await instance.sessions.messages({ sessionID: id }, later.call());
    await instance.transcripts!.watch(id, later.call());
    await env.subscribe().then(
      () => assert(false, "A call of the previous start was accepted"),
      () => {},
    );
    assertEquals(hooks.questions.length, count);
    await instance.hooks!.configure!([
      {
        hook: "session.start",
        policy: { timeoutMs: 1000, onError: "fail-open" },
      },
    ], later.call());
    await instance.sessions.messages({ sessionID: id }, later.call());
    await instance.transcripts!.watch(id, later.call());
    assertEquals(hooks.questions.length, count, "A history read was reported");
    await env.send("allowed", { ...env, ...later });
    const { invocation } = await hooks.question("session.start", 1);
    assertEquals(
      [invocation.payload.origin, invocation.startToken],
      ["resume", later.binding.startToken],
    );
    const { request } = await later.observe("request.upsert");
    assertEquals(request.sessionID, id, "A stopped start kept its hooks");
    assertEquals(hooks.questions.length, count + 1);
  }));

Deno.test("ACP carries out a hook's decision while nothing consumes its events", () =>
  withResources("ACP hook under backpressure", async () => {
    const env = await startHooked("fail-closed", 1);
    await env.send();
    const { answer } = await env.hooks.question(approvalHook);
    const resume = env.stall();
    try {
      await env.instance.sessions.create!({}, env.call());
      answer({ action: "allow" });
      await savedTurn(`${env.settings.cwd}/acp-regression`, env.id);
      assertEquals(await env.toolRuns(), 1);
      assert(!env.events.some((event) => event.type === "request.resolved"));
    } finally {
      resume();
    }
    assertEquals((await env.observe("request.resolved")).by, "hook");
    assertEquals((await env.observe("turn.ended")).outcome, "completed");
  }));
