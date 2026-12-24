// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { parseJsonRecord } from "@otk/json";
import {
  type AdapterContext,
  AdapterError,
  type AdapterEvent,
  type AdapterHookHost,
  type ConformanceFixture,
  type ConformanceScenario,
  type CorrelationID,
  createAdapterReducer,
  createStartScope,
  type EventEnvelope,
  evidenceMarkdown,
  type OperationID,
  type PartID,
  type PromptPart,
  type RequestID,
  type RequestOffer,
  runAdapterConformance,
  type SessionID,
  transcriptMessages,
  type WatchID,
  type WorkspaceRef,
} from "@otk/adapter";
import {
  createLocalHost,
  type Forward,
  type LocalHost,
  type PipedProcess,
} from "@otk/harness-local";
import { FakeLlm } from "../../../tests/support/fake-llm.ts";
import { recordingHooks } from "../../../tests/support/hook-host.ts";
import {
  bounded,
  resources,
  tempDir,
  withResources,
} from "../../../tests/support/resources.ts";
import { createOpenCodeV2Prototype } from "../mod.ts";
import {
  acceptedReceipt,
  nativeOffer,
  optionValues,
  permissionReply,
  sessionActiveOptions,
  verdictReply,
} from "../adapter.ts";
import { deliveredProgress, endedStatus } from "../delivery.ts";
import { Connection, lines, type NativeEvent } from "../http.ts";
import { HookObserver } from "../hooks.ts";
import { nativePrompt } from "../prompt.ts";
import { coldMessages, Transcript } from "../transcript.ts";

const binary = Deno.env.get("OTK_TEST_PROTO_V2");
const first = "Hello 🐈";
const overlap = " during-cut";
const last = " done.";

async function settings(
  root: string,
  provider: FakeLlm,
): Promise<AdapterContext["settings"]> {
  const env = Object.fromEntries(
    Object.entries({
      HOME: "home",
      XDG_CONFIG_HOME: "config",
      XDG_DATA_HOME: "data",
      XDG_CACHE_HOME: "cache",
      XDG_STATE_HOME: "state",
    }).map(([key, path]) => [key, `${root}/${path}`]),
  );
  for (const path of Object.values(env)) {
    await Deno.mkdir(path, { recursive: true });
  }
  const cwd = `${root}/project`;
  await Deno.mkdir(cwd);
  const git = await new Deno.Command("git", {
    args: ["init", "-q", cwd],
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(git.success, new TextDecoder().decode(git.stderr));
  await Deno.mkdir(`${env.XDG_CONFIG_HOME}/opencode`);
  await Deno.writeTextFile(
    `${env.XDG_CONFIG_HOME}/opencode/opencode.json`,
    JSON.stringify({
      model: "fake/scripted",
      providers: {
        fake: {
          package: "aisdk:@ai-sdk/openai-compatible",
          settings: {
            baseURL: `http://127.0.0.1:${provider.port}/v1`,
            apiKey: "fixture",
          },
          models: {
            scripted: { name: "Scripted", type: "chat" },
            alternate: { name: "Alternate", type: "chat" },
          },
        },
      },
      permissions: [{ action: "shell", resource: "*", effect: "ask" }],
      policies: [{
        action: "experimental.tool.auto",
        resource: "shell:*human-only*",
        effect: "deny",
      }],
    }),
  );
  return {
    binary,
    cwd,
    env: {
      ...env,
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
      OPENCODE_DISABLE_CLAUDE_CODE_SKILLS: "1",
      OPENCODE_FILEWATCHER_DISABLE: "1",
    },
  };
}

/** `owner` replaces the client request as the lifetime of the native request. */
type Row = Record<string, unknown>;
type Intercept = (
  request: Request,
  forward: (owner?: AbortSignal) => Promise<Response>,
) => Promise<Response>;

function transport(
  host: LocalHost,
  releaseOverlap?: () => void,
  intercept?: Intercept,
  nativeEnd?: string,
) {
  const children = new Set<PipedProcess>();
  const routes = new Set<Forward>();
  const overlaps = Promise.withResolvers<void>();
  let dropPromptResponse = false;
  let snapshots = 0;
  let observedOverlap = false;
  let lostReceipt = false;
  let nativePrompts = 0;
  let approvalReplies = 0;
  let native: { readonly origin: URL; readonly headers: Headers } | undefined;
  let duringSessionList: (() => Promise<void>) | undefined;
  let monitored: Promise<void> | undefined;

  /** Watches the native stream apart from the adapter until `text` was sent. */
  async function monitor(request: Request, text: string) {
    const done = new AbortController();
    const feed = await fetch(request, { signal: done.signal });
    assert(feed.body);
    await lines(feed.body, (line) => {
      if (line.startsWith("data:") && line.includes(text)) done.abort();
    }, done.signal);
    assert(done.signal.aborted, "The native stream ended too early");
  }

  function inspectSSE(response: Response): Response {
    if (!releaseOverlap || !response.body) return response;
    const decoder = new TextDecoder();
    const needle = `"delta":${JSON.stringify(overlap)}`;
    let tail = "";
    const tapped = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          const combined = tail + decoder.decode(chunk, { stream: true });
          controller.enqueue(chunk);
          if (combined.includes(needle)) {
            observedOverlap = true;
            overlaps.resolve();
          }
          tail = combined.slice(-needle.length);
        },
      }),
    );
    return new Response(tapped, {
      status: response.status,
      headers: response.headers,
    });
  }

  function proxy(route: Forward) {
    const destination = route.address;
    return Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const { pathname, search } = new URL(request.url);
        const target = new URL(pathname + search, destination);
        native ??= {
          origin: new URL(destination),
          headers: new Headers({
            authorization: request.headers.get("authorization") ?? "",
            "content-type": "application/json",
          }),
        };
        if (/\/permission\/[^/]+\/reply$/.test(pathname)) approvalReplies++;
        if (nativeEnd && !monitored && pathname === "/api/event") {
          monitored = monitor(new Request(target, request), nativeEnd);
          void monitored.catch(() => {});
        }
        const forward = (owner: AbortSignal = request.signal) => {
          if (request.method === "POST" && pathname.endsWith("/prompt")) {
            nativePrompts++;
          }
          return fetch(new Request(target, request), { signal: owner });
        };
        const response =
          await (intercept ? intercept(request, forward) : forward());
        if (pathname === "/api/event") return inspectSSE(response);
        const change = duringSessionList;
        if (
          change && request.method === "GET" && pathname === "/api/session"
        ) {
          duringSessionList = undefined;
          const body = await response.arrayBuffer();
          await change();
          return new Response(body, {
            status: response.status,
            headers: response.headers,
          });
        }
        if (
          dropPromptResponse && request.method === "POST" &&
          pathname.endsWith("/prompt")
        ) {
          dropPromptResponse = false;
          assert(
            response.ok,
            `Cannot lose a rejected receipt: ${response.status}`,
          );
          await response.arrayBuffer();
          lostReceipt = true;
          return new Response("Fixture lost the native admission receipt", {
            status: 503,
          });
        }
        if (
          releaseOverlap &&
          new URLSearchParams(search).get("limit") !== "100" &&
          pathname.endsWith("/message") &&
          ++snapshots === 2
        ) {
          const body = await response.arrayBuffer();
          releaseOverlap();
          await overlaps.promise;
          return new Response(body, {
            status: response.status,
            headers: response.headers,
          });
        }
        return response;
      },
    );
  }

  const wrapped: LocalHost = {
    ...host,
    process: {
      ...host.process,
      async pipe(input, signal) {
        const child = await host.process.pipe(input, signal);
        children.add(child);
        const remove = () => children.delete(child);
        void child.exited.then(remove, remove);
        return child;
      },
    },
    async forward(target, signal) {
      const route = await host.forward(target, signal);
      const server = proxy(route);
      const closed = Promise.all([route.closed, server.finished]).then(
        () => {},
      );
      const owned: Forward = {
        closed,
        address: `http://127.0.0.1:${server.addr.port}`,
        async close() {
          overlaps.resolve();
          await Promise.all([route.close(), server.shutdown()]);
        },
      };
      routes.add(owned);
      const remove = () => routes.delete(owned);
      void closed.then(remove, remove);
      return owned;
    },
  };
  return {
    host: wrapped,
    promptWrites: () => nativePrompts,
    approvalReplies: () => approvalReplies,
    /** Another client of the same server, past the adapter. */
    async native(method: string, path: string, body?: Row) {
      assert(native, "The adapter has not reached the server yet");
      const response = await fetch(new URL(path, native.origin), {
        method,
        headers: native.headers,
        body: body && JSON.stringify(body),
      });
      const text = await response.text();
      assert(response.ok, `${method} ${path}: ${response.status} ${text}`);
      return text ? parseJsonRecord(JSON.parse(text)).data : undefined;
    },
    async nativeEnd() {
      assert(monitored, "The native stream is not monitored");
      await monitored;
    },
    arm() {
      dropPromptResponse = true;
    },
    duringSessionList(change: () => Promise<void>) {
      duringSessionList = change;
    },
    async crash() {
      assertEquals(children.size, 1, "Expected just one owned native runtime");
      await [...children][0].signal("KILL");
    },
    assertClean(scenario: ConformanceScenario) {
      assertEquals(children.size, 0);
      assertEquals(routes.size, 0);
      if (scenario === "mid-turn-watch") {
        assert(
          observedOverlap,
          "No native delta overlapped the snapshot request",
        );
      }
      if (scenario === "effect-fence") {
        assert(
          lostReceipt,
          "The fault did not follow a successful native admission",
        );
      }
    },
  };
}

async function fixture(
  scenario: ConformanceScenario,
  intercept?: Intercept,
): Promise<
  ConformanceFixture & {
    readonly provider: FakeLlm;
    nativeEnd(): Promise<void>;
    native(method: string, path: string, body?: Row): Promise<unknown>;
  }
> {
  const root = await tempDir("v2-prototype-");
  const host = await createLocalHost(root);
  const provider = new FakeLlm();
  const firstSettings = await settings(`${root}/a`, provider);
  const secondSettings = scenario === "instance-isolation"
    ? await settings(`${root}/b`, provider)
    : undefined;
  const prompt = `prototype-${scenario}-first`;
  const secondPrompt = `prototype-${scenario}-second`;
  const secondText = "Second response 🐕";
  let finalText: string | undefined;
  let releaseOverlap: (() => void) | undefined;
  let toolExitCode: number | undefined;
  let release = () => provider.releaseAll();
  const floodEnd = scenario === "backpressure" ? " flooded" : undefined;
  if (floodEnd) {
    const flood = (size: number) => [first, ...Array(size).fill("x"), floodEnd];
    const chunks = flood(1000);
    ({ release } = provider.queueHeld({ forPrompt: prompt, chunks }));
    for (let turn = 0; turn < 2; turn++) {
      provider.queueHeld({ forPrompt: secondPrompt, chunks: flood(50) });
    }
    finalText = chunks.join("");
  } else if (scenario === "mid-turn-watch") {
    const stepped = provider.queueStepped({
      forPrompt: prompt,
      chunks: [first, overlap, last],
    });
    stepped.next();
    releaseOverlap = stepped.next;
    finalText = first + overlap + last;
  } else if (scenario === "admission-and-stream") {
    const stepped = provider.queueStepped({
      forPrompt: prompt,
      chunks: [first, last],
    });
    stepped.next();
    finalText = first + last;
  } else if (scenario === "abort") {
    provider.queueHeld({ forPrompt: prompt, chunks: [first] });
  } else if (
    scenario === "approval" || scenario === "runtime-restart" ||
    scenario === "pull-watermark"
  ) {
    toolExitCode = 7;
    provider.queue({
      forPrompt: prompt,
      tool: {
        name: "shell",
        input: {
          command: "printf 'prototype tool'; exit 7",
          workdir: firstSettings.cwd,
        },
      },
    }, { forPrompt: prompt, chunks: ["Observed tool result."] });
  } else if (scenario === "instance-isolation") {
    finalText = first + last;
    provider.queue(
      { forPrompt: prompt, chunks: [first, last] },
      { forPrompt: secondPrompt, chunks: [secondText] },
    );
  }
  if (scenario === "effect-fence" || scenario === "runtime-restart") {
    provider.queue({ forPrompt: secondPrompt, chunks: [secondText] });
  }
  /** The model asks for the same shell command each time. */
  function gatedTool(automation: RequestOffer["automation"]) {
    const gate = `gated ${automation} ${crypto.randomUUID()}`;
    provider.queue({
      forPrompt: gate,
      tool: {
        name: "shell",
        input: {
          command: `printf x >> ${automation}-runs`,
          workdir: firstSettings.cwd,
        },
      },
    }, { forPrompt: gate, chunks: ["Observed the gated tool."] });
    return gate;
  }
  async function toolRuns() {
    let runs = 0;
    for (const automation of ["allowed", "human-only"]) {
      const path = `${firstSettings.cwd}/${automation}-runs`;
      runs += (await Deno.stat(path).catch(() => ({ size: 0 }))).size;
    }
    return runs;
  }
  const triggerHook: ConformanceFixture["triggerHook"] = async (
    hook,
    { instance, sessionID, call },
  ) => {
    const path = `/api/session/${sessionID}`;
    if (hook === "session.end") {
      const { session } = await instance.sessions.create!({}, call());
      await observed.native("DELETE", `/api/session/${session.id}`);
    } else if (hook === "context.compact") {
      await observed.native("POST", `${path}/compact`, {});
    } else if (hook === "subagent.start") {
      const task = `delegated ${crypto.randomUUID()}`;
      const gate = `delegate ${crypto.randomUUID()}`;
      provider.queue(
        {
          forPrompt: gate,
          tool: {
            name: "subagent",
            input: { agent: "general", description: "Fixture", prompt: task },
          },
        },
        { forPrompt: gate, chunks: ["Delegated."] },
        {
          forPrompt: task,
          chunks: ["Done."],
        },
      );
      await instance.turns!.send(makePrompt(sessionID, gate), call());
    }
    await observed.native("POST", `/api/experimental${path.slice(4)}/wait`);
  };
  const observed = transport(
    host,
    releaseOverlap,
    intercept,
    floodEnd ??
      (scenario === "approval" ? "session.execution.succeeded" : undefined),
  );
  return {
    registration: createOpenCodeV2Prototype({
      host: () => Promise.resolve(observed.host),
    }),
    settings: firstSettings,
    missingSettings: { ...firstSettings, binary: `${root}/missing-opencode` },
    unknownSettings: { ...firstSettings, binary: "false" },
    secondSettings,
    provider,
    expectedVersion: "2.5.1",
    prompt,
    secondPrompt,
    finalText,
    secondText,
    toolExitCode,
    replyChoice: "once",
    release,
    flooded: floodEnd ? observed.nativeEnd : undefined,
    nativeEnd: observed.nativeEnd,
    // The server joins the deltas of about 100 ms into one event.
    highWaterMark: floodEnd ? 4 : undefined,
    armAdmissionFault: observed.arm,
    promptWrites: observed.promptWrites,
    gatedTool,
    toolRuns,
    triggerHook,
    approvalReplies: observed.approvalReplies,
    native: observed.native,
    async savedApprovals() {
      const saved = await observed.native("GET", "/api/permission/saved");
      assert(Array.isArray(saved));
      return saved.length;
    },
    async endRequest(sessionID) {
      const path = `/api/session/${sessionID}/permission`;
      const pending = await observed.native("GET", path);
      assert(Array.isArray(pending));
      assertEquals(pending.length, 1, "Expected one native request");
      await observed.native("POST", `${path}/${pending[0].id}/reply`, {
        decision: "reject",
      });
    },
    restart: observed.crash,
    duringSessionList: observed.duringSessionList,
    assertClean: () => observed.assertClean(scenario),
    dispose: () => provider.stop(),
  };
}

/** Hook scenarios also cut the event stream, and see the adapter recover. */
async function openConformance(scenario: ConformanceScenario) {
  if (!scenario.startsWith("hook-")) return await fixture(scenario);
  const listed = new Set<() => void>();
  const tap = sseTap(async (request, forward) => {
    const response = await forward();
    if (new URL(request.url).pathname === "/api/permission/request") {
      for (const done of listed) done();
    }
    return response;
  });
  return {
    ...await fixture(scenario, tap.intercept),
    async reconnect() {
      const before = tap.connections;
      const { promise, resolve } = Promise.withResolvers<void>();
      listed.add(resolve);
      tap.disconnect();
      // The adapter lists the pending requests once its stream is back.
      await bounded("reconnected stream", promise, 12000);
      listed.delete(resolve);
      assertEquals(tap.connections, before + 1);
    },
  };
}

Deno.test({
  name: "OpenCode 2.5.1 live conformance over forwarded HTTP and SSE",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode prototype conformance", async () => {
      const report = await runAdapterConformance({
        name: "OpenCode V2 2.5.1 live conformance",
        proof: "Live proven",
        deadlineMs: 30000,
        open: openConformance,
      });
      console.info(evidenceMarkdown(report));
      const reportPath = Deno.env.get("OTK_TEST_PROTO_V2_REPORT");
      if (reportPath) {
        await Deno.writeTextFile(reportPath, evidenceMarkdown(report));
      }
      assertEquals(
        report.rows.map((row) => row.state),
        Array(15).fill("Live proven"),
        JSON.stringify(report.rows),
      );
    }),
});

Deno.test({
  name: "OpenCode 2.5.1 native options can be changed and read back",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode prototype options", async () => {
      const environment = await fixture("lifecycle");
      const settled = Promise.withResolvers<string>();
      const changed = Promise.withResolvers<string>();
      let completed = 0;
      const scope = createStartScope(({ event }) => {
        if (event.type === "turn.ended") {
          (++completed === 1 ? settled : changed).resolve(event.outcome);
        }
      });
      const instance = environment.registration.create({
        settings: environment.settings,
        instanceID: "options",
        ...scope.channels,
      });
      const start = scope.begin();
      const call = {
        startToken: start.startToken,
        signal: start.signal,
        operationID: "options" as OperationID,
        beforeEffect: () => Promise.resolve(),
      };
      resources().defer("adapter option fixture", async () => {
        try {
          await instance.stop(call);
        } finally {
          start.revoke();
        }
      });
      await instance.start(call);
      assert(
        instance.sessions.create && instance.options?.list &&
          instance.options.set && instance.turns?.send,
      );
      const { session } = await instance.sessions.create({}, call);
      assertEquals(
        await instance.options.set({
          sessionID: session.id,
          options: { model: "fake/scripted" },
        }, call),
        { applied: { model: "fake/scripted" } },
      );
      await instance.turns.send({
        sessionID: session.id,
        correlation: "native-catalog" as CorrelationID,
        parts: [{ kind: "text", text: "Initialize the fixture model." }],
      }, call);
      assertEquals(
        await bounded("fixture turn", settled.promise, 12000),
        "completed",
      );
      const { options: available } = await instance.options.list(
        session.id,
        call,
      );
      const mode = available.find((option) =>
        option.key === "mode" && option.kind === "select" &&
        option.choices?.some((choice) => choice.id === "plan")
      );
      assert(
        mode,
        `Native plan mode is unavailable: ${JSON.stringify(available)}`,
      );
      const model = available.find((option) => option.key === "model");
      assertEquals(model?.value, "fake/scripted");
      assert(
        model?.choices?.some((choice) => choice.id === "fake/alternate"),
      );
      const selected = { mode: "plan", model: "fake/alternate" };
      assertEquals(
        await instance.options.set({
          sessionID: session.id,
          options: selected,
        }, call),
        { applied: selected },
      );
      const { options: updated } = await instance.options.list(
        session.id,
        call,
      );
      assertEquals(
        updated.find((option) => option.key === "mode")?.value,
        "plan",
      );
      assertEquals(
        updated.find((option) => option.key === "model")?.value,
        "fake/alternate",
      );
      assertEquals(environment.provider.requests.at(-1)?.model, "scripted");
      await instance.turns.send(
        makePrompt(session.id, "Use the alternate fixture model"),
        call,
      );
      assertEquals(
        await bounded("alternate model response", changed.promise, 12000),
        "completed",
      );
      assertEquals(environment.provider.requests.at(-1)?.model, "alternate");
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 recovers a native admission after a fresh adapter start",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode cold admission recovery", async () => {
      const environment = await fixture("lifecycle");
      resources().defer("provider", () => environment.dispose?.());
      const settled = Promise.withResolvers<string>();
      async function start(instanceID: string) {
        const scope = createStartScope(({ event }) => {
          if (event.type === "turn.ended") settled.resolve(event.outcome);
        });
        const instance = environment.registration.create({
          settings: environment.settings,
          instanceID,
          ...scope.channels,
        });
        const binding = scope.begin();
        const call = {
          startToken: binding.startToken,
          signal: binding.signal,
          operationID: instanceID as OperationID,
          beforeEffect: () => Promise.resolve(),
        };
        async function stop() {
          try {
            await instance.stop(call);
          } finally {
            binding.revoke();
          }
        }
        resources().defer(instanceID, stop);
        await instance.start(call);
        return { instance, stop, call };
      }

      const first = await start("initial");
      assert(first.instance.sessions.create && first.instance.turns?.send);
      const { session } = await first.instance.sessions.create({}, first.call);
      const input = {
        sessionID: session.id,
        correlation: "cold-admission" as CorrelationID,
        parts: [{
          kind: "text" as const,
          text: "Preserve the same native admission.",
        }],
      };
      const admitted = await first.instance.turns.send(input, first.call);
      assert(admitted.messageID?.startsWith("msg_"));
      assertEquals(
        await bounded("native turn", settled.promise, 12000),
        "completed",
      );
      await first.stop();

      const second = await start("reopened");
      assert(second.instance.turns?.send);
      const recovered = await second.instance.turns.send(input, {
        ...second.call,
        beforeEffect: () =>
          Promise.reject(new Error("Retry attempted a second native write")),
      });
      assertEquals(recovered, { ...admitted, disposition: "handled" });
      assertEquals(
        await second.instance.turns.lookup?.(
          session.id,
          input.correlation,
          second.call,
        ),
        {
          status: "completed",
          turnID: admitted.turnID,
          messageID: admitted.messageID,
        },
      );
      await second.stop();
      await environment.assertClean?.();
    }),
});

function transcriptFixture() {
  const sessionID = "fixture-session" as SessionID;
  const events: EventEnvelope[] = [];
  const reducer = createAdapterReducer("fixture");
  const transcript = new Transcript(sessionID, (event) => {
    events.push({ event, seq: events.length + 1, startToken: "fixture" });
  });
  return {
    transcript,
    events,
    frame(type: string, data: Record<string, unknown> = {}) {
      transcript.accept({
        type: `session.text.${type}`,
        created: 30,
        data: { sessionID, assistantMessageID: "message", ordinal: 0, ...data },
      });
    },
    messages() {
      return transcriptMessages(
        events.reduce(reducer.reduce, reducer.initial)
          .transcripts.get(sessionID),
      );
    },
  };
}

const snapshotPrefix = (value: string) => ({
  data: [{
    id: "message",
    type: "assistant",
    time: { created: 30 },
    content: [{ type: "text", text: value }],
  }],
});

Deno.test("OpenCode reads no further line while one is held, until the stream is given up", async () => {
  const lifetime = new AbortController();
  const held = [
    Promise.withResolvers<void>(),
    Promise.withResolvers<void>(),
  ];
  const reached = Promise.withResolvers<void>();
  const seen: string[] = [];
  const body = new Response("a\nb\nc\n").body!;
  const reading = lines(body, (line) => {
    seen.push(line);
    if (line === "b") reached.resolve();
    return held[seen.length - 1]?.promise;
  }, lifetime.signal);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(seen, ["a"]);
  held[0].resolve();
  await reached.promise;
  lifetime.abort();
  await reading;
  assertEquals(seen, ["a", "b"]);
});

Deno.test("OpenCode SSE readiness removes its cancellation listener", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      if (new URL(request.url).pathname === "/api/info") {
        return Response.json({ version: "fixture" });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(
            'data: {"type":"server.connected"}\n\n',
          ));
        },
      });
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  );
  const signal = new AbortController().signal;
  const listeners = new Set<EventListenerOrEventListenerObject>();
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  signal.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (type === "abort") listeners.add(listener);
    add(type, listener, options);
  };
  signal.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | EventListenerOptions,
  ) => {
    if (type === "abort") listeners.delete(listener);
    remove(type, listener, options);
  };
  const child: PipedProcess = {
    stdin: new WritableStream(),
    stdout: new ReadableStream(),
    exited: new Promise(() => {}),
    signal: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const route: Forward = {
    address: `http://127.0.0.1:${server.addr.port}`,
    closed: server.finished,
    close: () => server.shutdown(),
  };
  const connection = new Connection(
    child,
    route,
    new AbortController().signal,
    "fixture",
    () => {},
  );
  try {
    await bounded("fixture SSE ready", connection.ready(signal));
    assertEquals(listeners.size, 0);
  } finally {
    await connection.close();
  }
});

Deno.test("OpenCode snapshot ahead of SSE skips overlap and appends only its suffix", () => {
  const session = transcriptFixture();
  const watch = session.transcript.begin("watch" as WatchID);
  session.frame("started");
  session.frame("delta", { delta: "🐈" });
  session.transcript.install(watch, snapshotPrefix("🐈 overdue"));
  session.frame("delta", { delta: " overdue!" });
  assertEquals(session.messages()[0].parts[0], {
    id: "message:text:0" as PartID,
    kind: "text",
    text: "🐈 overdue!",
  });
  const continuation = session.events.at(-1)?.event;
  assert(continuation?.type === "part.delta");
  assertEquals([
    continuation.offset,
    continuation.baseRevision,
    continuation.revision,
  ], [10, 0, 1]);
});

Deno.test("OpenCode keeps buffered deltas across cancel and superseding watches", () => {
  const session = transcriptFixture();
  const cancelled = "cancelled" as WatchID;
  session.transcript.begin(cancelled);
  session.frame("started");
  session.frame("delta", { delta: "🐈" });
  session.transcript.cancel(cancelled);
  session.transcript.begin("superseded" as WatchID);
  session.frame("delta", { delta: " kept" });
  const latest = session.transcript.begin("latest" as WatchID);
  session.transcript.install(latest, snapshotPrefix("🐈"));
  session.frame("delta", { delta: "!" });
  assertEquals(session.messages()[0].parts[0], {
    id: "message:text:0" as PartID,
    kind: "text",
    text: "🐈 kept!",
  });
});

Deno.test("OpenCode rejects delayed overlap on an unfinished snapshot without a start frame", () => {
  const session = transcriptFixture();
  const watch = session.transcript.begin("watch" as WatchID);
  session.transcript.install(watch, snapshotPrefix("🐈 ready"));
  session.frame("delta", { delta: " ready" });
  const invalid = session.events.at(-1)?.event;
  assert(invalid?.type === "transcript.invalid");
  assertEquals(invalid.reason, "gap");
  assert(!session.events.some(({ event }) => event.type === "part.delta"));
  assertEquals(session.messages()[0].parts[0], {
    id: "message:text:0" as PartID,
    kind: "text",
    text: "🐈 ready",
  });
  const replacement = session.transcript.begin("replacement" as WatchID);
  session.transcript.install(replacement, snapshotPrefix("🐈 ready!"));
  assertEquals(session.messages()[0].parts[0], {
    id: "message:text:0" as PartID,
    kind: "text",
    text: "🐈 ready!",
  });
});

Deno.test("OpenCode session rows report their selected mode and model as active options", () => {
  assertEquals(
    sessionActiveOptions({
      agent: "plan",
      model: { providerID: "fake", id: "scripted" },
    }),
    { mode: "plan", model: "fake/scripted" },
  );
  assertEquals(sessionActiveOptions({ agent: "build" }), { mode: "build" });
  assertEquals(
    sessionActiveOptions({ model: { id: "no-provider" } }),
    undefined,
  );
});

Deno.test("OpenCode permissions map to approvals and keep an unnamed action for a human", () => {
  const row = { id: "per_1", sessionID: "ses_1", resources: ["ls"] };
  const offer = nativeOffer(
    { ...row, action: "shell", message: "Needs a shell" },
    "runtime",
  );
  assert(offer.kind === "approval");
  assertEquals(
    [offer.title, offer.action, offer.description, offer.detail],
    ["shell", "shell", "Needs a shell", ["ls"]],
  );
  assertEquals(
    [offer.lifetime, offer.runtimeID, offer.automation],
    ["callback", "runtime", "allowed"],
  );
  assertEquals(offer.choices.map(({ id, scope }) => [id, scope]), [
    ["once", "once"],
    ["always", "always"],
    ["reject", undefined],
  ]);
  const unnamed = nativeOffer(row, "runtime");
  assert(unnamed.kind === "unknown");
  assertEquals(
    [unnamed.nativeKind, unnamed.automation, unnamed.payload],
    ["permission", "human-only", row],
  );
  assertEquals(
    permissionReply(offer, { kind: "approval", choiceID: "always" }),
    { decision: "always" },
  );
  assertEquals(
    permissionReply(offer, {
      kind: "approval",
      choiceID: "reject",
      note: "Use make",
    }),
    { decision: "reject", message: "Use make" },
  );
  for (const target of [offer, unnamed]) {
    assertEquals(permissionReply(target, { kind: "dismiss" }), {
      decision: "reject",
    });
  }
  assertEquals(
    permissionReply(offer, { kind: "approval", choiceID: "forever" }),
    undefined,
  );
  assertEquals(
    permissionReply(unnamed, { kind: "approval", choiceID: "once" }),
    undefined,
  );
  assertEquals(
    permissionReply(offer, { kind: "form", values: {} }),
    undefined,
  );
  assertEquals(
    nativeOffer(
      { ...row, action: "shell", metadata: { required: true } },
      "runtime",
    ).automation,
    "human-only",
    "A policy's mandatory approval was left to automation",
  );
  assertEquals(
    [
      verdictReply(offer, { action: "allow", choiceID: "once" }),
      verdictReply(offer, { action: "allow", choiceID: "forever" }),
      verdictReply(offer, { action: "deny", reason: "Use make" }),
      verdictReply(unnamed, { action: "deny", reason: "" }),
    ],
    [
      { decision: "once" },
      { decision: "reject" },
      { decision: "reject", message: "Use make" },
      { decision: "reject" },
    ],
  );
  assertEquals(acceptedReceipt({ kind: "dismiss" }), { status: "accepted" });
  assertEquals(
    acceptedReceipt({
      kind: "approval",
      choiceID: "reject",
      note: "Use make",
    }),
    { status: "accepted" },
  );
  assertEquals(acceptedReceipt({ kind: "dismiss", reason: "Not now" }), {
    status: "accepted",
    reason: "native-dismiss-reason-not-delivered",
  });
});

Deno.test("OpenCode prompts map parts to native text and attachments, or are refused", () => {
  const text = { kind: "text", text: "Read these" } as const;
  assertEquals(nativePrompt({ parts: [text], delivery: "send" }), {
    text: "Read these",
    files: undefined,
  });
  assertEquals(
    nativePrompt({
      parts: [
        { kind: "file", path: "/work/a b#1.txt", mime: "text/plain" },
        text,
        { kind: "image", mime: "image/png", dataBase64: "AA==" },
        { kind: "image", mime: "image/png", path: "/work/shot.png" },
      ],
    }),
    {
      text: "Read these",
      files: [
        { uri: "file:///work/a%20b%231.txt", name: "a b#1.txt" },
        { uri: "data:image/png;base64,AA==" },
        { uri: "file:///work/shot.png", name: "shot.png" },
      ],
    },
  );
  const refused = [
    [{ parts: [text], delivery: "queue" }, "unsupported"],
    [{ parts: [text], delivery: "future" }, "unsupported"],
    [{ parts: [text, text] }, "unsupported"],
    [
      { parts: [text, { kind: "audio" } as unknown as PromptPart] },
      "unsupported",
    ],
    [{ parts: [{ kind: "file", path: "relative.txt" }] }, "invalid"],
    [{ parts: [{ kind: "image", mime: "image/png" }] }, "invalid"],
    [{ parts: [] }, "invalid"],
  ] as const;
  for (const [input, category] of refused) {
    const error = assertThrows(() => nativePrompt(input), AdapterError);
    assertEquals([error.category, error.effect], [category, "none"]);
  }
});

Deno.test("OpenCode delivery evidence follows the run of the newest input", () => {
  const session = (idle: number, busy: number, outcome?: string) => ({
    time: { idle, busy },
    outcome,
  });
  const newest = { createdAt: 10, newest: true };
  assertEquals(deliveredProgress(session(5, 11), newest), {
    status: "running",
  });
  assertEquals(deliveredProgress(session(20, 11, "succeeded"), newest), {
    status: "completed",
    outcome: "completed",
  });
  assertEquals(deliveredProgress(session(20, 11, "interrupted"), newest), {
    status: "failed",
    outcome: "interrupted",
  });
  assertEquals(deliveredProgress(session(20, 11), newest), {
    status: "unknown",
    outcome: undefined,
  });
  const older = { createdAt: 10, newest: false };
  assertEquals(deliveredProgress(session(5, 11), older), {
    status: "unknown",
  });
  assertEquals(deliveredProgress(session(20, 11, "succeeded"), older), {
    status: "unknown",
    outcome: "completed",
  });
  assertEquals(deliveredProgress({}, { newest: true }), { status: "unknown" });
  assertEquals(
    (["completed", "interrupted", "failed"] as const).map(endedStatus),
    ["completed", "failed", "failed"],
  );
});

Deno.test("OpenCode reports the applied value of each changed option", () => {
  const options = [
    { key: "mode", label: "Mode", kind: "select", value: "plan" },
    { key: "model", label: "Model", kind: "select", value: "fake/scripted" },
    { key: "unset", label: "Unset", kind: "text" },
  ];
  assertEquals(optionValues(options, ["mode", "unset", "absent"]), {
    mode: "plan",
  });
});

Deno.test("OpenCode live inbox files match cold history", () => {
  const session = transcriptFixture();
  const watch = session.transcript.begin("watch" as WatchID);
  session.transcript.install(watch, { data: [] });
  const payload = {
    text: "Attached",
    files: [{ data: "ZmlsZQ==", mime: "text/plain", name: "example.txt" }],
  };
  session.transcript.accept({
    type: "session.inbox.enqueued",
    data: { inboxID: "user", item: { type: "user", payload } },
    created: 50,
  });
  const history = coldMessages({
    data: [{ id: "execution-idle", type: "idle", time: { created: 51 } }, {
      id: "user",
      type: "user",
      time: { created: 50 },
      ...payload,
    }],
  });
  assertEquals(history.length, 1);
  const [cold] = history;
  assertEquals(cold.parts.length, 2);
  assertEquals(session.messages(), [cold]);
  for (const inboxID of ["user", "never-seen"]) {
    session.transcript.accept({
      type: "session.inbox.cancelled",
      data: { inboxID },
    });
  }
  assertEquals(session.messages(), []);
  assertEquals(
    session.events.filter(({ event }) => event.type === "message.remove")
      .length,
    1,
  );
});

async function openObserved(
  scenario: ConformanceScenario,
  intercept?: Intercept,
  highWaterMark?: number,
  hooks?: AdapterHookHost,
) {
  const fixtureEnvironment = await fixture(scenario, intercept);
  resources().defer("fixture provider", () => fixtureEnvironment.dispose?.());
  const events: AdapterEvent[] = [];
  const waiters = new Set<(event: AdapterEvent) => void>();
  let stalled: Promise<void> | undefined;
  function deliver({ event }: EventEnvelope) {
    events.push(event);
    for (const wait of waiters) wait(event);
  }
  const scope = createStartScope(
    (entry) => stalled?.then(() => deliver(entry)) ?? deliver(entry),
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
  const instance = fixtureEnvironment.registration.create({
    settings: fixtureEnvironment.settings,
    instanceID: "regression",
    ...scope.channels,
  });
  const start = scope.begin();
  function call(beforeEffect = () => Promise.resolve()) {
    return {
      startToken: start.startToken,
      signal: start.signal,
      operationID: crypto.randomUUID() as OperationID,
      beforeEffect,
    };
  }
  resources().defer("fixture start", async () => {
    try {
      await instance.stop(call());
    } finally {
      start.revoke();
    }
  });
  await instance.start(call());
  async function observe<T extends AdapterEvent["type"]>(
    type: T,
    filter: (event: Extract<AdapterEvent, { type: T }>) => boolean = () => true,
    since = 0,
  ) {
    type Match = Extract<AdapterEvent, { type: T }>;
    const match = (event: AdapterEvent): event is Match =>
      event.type === type && filter(event as Match);
    const prior = events.slice(since).find(match);
    if (prior) return prior;
    const done = Promise.withResolvers<Match>();
    const waiter = (event: AdapterEvent) => {
      if (match(event)) done.resolve(event);
    };
    waiters.add(waiter);
    try {
      return await bounded(type, done.promise, 12000);
    } finally {
      waiters.delete(waiter);
    }
  }
  const { sink } = scope;
  return {
    ...fixtureEnvironment,
    instance,
    call,
    observe,
    events,
    sink,
    stall,
  };
}

function makePrompt(sessionID: SessionID, value: string) {
  return {
    sessionID,
    correlation: crypto.randomUUID() as CorrelationID,
    parts: [{ kind: "text" as const, text: value }],
  };
}

function sseTap(override?: Intercept) {
  const encoder = new TextEncoder();
  let controller: TransformStreamDefaultController<Uint8Array>;
  let connections = 0;
  const intercept: Intercept = async (request, forward) => {
    const response = await (override ? override(request, forward) : forward());
    if (new URL(request.url).pathname !== "/api/event" || !response.body) {
      return response;
    }
    connections++;
    return new Response(
      response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          start(value) {
            controller = value;
          },
        }),
      ),
      { status: response.status, headers: response.headers },
    );
  };
  function raw(value: string) {
    controller.enqueue(encoder.encode(`data: ${value}\n\n`));
  }
  return {
    intercept,
    raw,
    emit(type: string, data: Record<string, unknown>) {
      raw(JSON.stringify({ type, data }));
    },
    disconnect() {
      controller.terminate();
    },
    get connections() {
      return connections;
    },
  };
}

Deno.test({
  name:
    "OpenCode 2.5.1 drops held pre-rewrite snapshots for revert and compaction",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode rewrite fence", async () => {
      let held: {
        reached: PromiseWithResolvers<void>;
        release: PromiseWithResolvers<void>;
      } | undefined;
      const tap = sseTap(async (request, forward) => {
        const response = await forward();
        const snapshot = held;
        const url = new URL(request.url);
        if (
          !snapshot || !url.pathname.endsWith("/message") ||
          url.searchParams.get("limit") !== "50"
        ) {
          return response;
        }
        const stale = await response.text();
        assert(stale.includes("Durable text before rewrite"));
        snapshot.reached.resolve();
        await snapshot.release.promise;
        return new Response(stale, {
          status: response.status,
          headers: response.headers,
        });
      });
      const { instance, call, observe, events } = await openObserved(
        "lifecycle",
        tap.intercept,
      );
      const { sessions, turns, transcripts } = instance;
      assert(sessions.create && turns?.send && transcripts?.watch);
      const { session: { id } } = await sessions.create({}, call());
      const sent = await turns.send(
        makePrompt(id, "Durable text before rewrite"),
        call(),
      );
      await observe("turn.ended", (event) => event.turnID === sent.turnID);
      const before = await sessions.messages({ sessionID: id }, call());
      const reset = await transcripts.watch(id, call());
      await observe("transcript.reset", (event) =>
        event.watchID === reset.watchID);
      let revision = before.historyRevision;
      for (const type of ["session.revert.committed", "session.compacted"]) {
        const index = events.length;
        held = {
          reached: Promise.withResolvers(),
          release: Promise.withResolvers(),
        };
        const watch = transcripts.watch(id, call());
        void watch.catch(() => {});
        try {
          await bounded("held native snapshot", held.reached.promise);
          tap.emit(type, { sessionID: id });
          const change = await observe("transcript.invalid", (event) =>
            event.sessionID === id, index);
          assert(change.historyRevision !== revision);
          revision = change.historyRevision;
          held.release.resolve();
          await assertRejects(() =>
            watch, AdapterError);
          assert(
            !events.slice(index).some((event) =>
              event.type === "transcript.reset"
            ),
          );
        } finally {
          held.release.resolve();
          held = undefined;
        }
      }
    }),
});

Deno.test({
  name: "OpenCode 2.5.1 answers an approval while nothing consumes its events",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode reply under backpressure", async () => {
      const environment = await openObserved("approval", undefined, 1);
      const { instance, call, observe, events, sink, stall, prompt } =
        environment;
      const { sessions, turns, requests } = instance;
      assert(sessions.create && turns && requests && prompt);
      const { session: { id } } = await sessions.create({}, call());
      await turns.send(makePrompt(id, prompt), call());
      const { request } = await observe("request.upsert");
      const resume = stall();
      const since = events.length;
      try {
        await sessions.create({}, call());
        assertEquals(
          await requests.reply({
            sessionID: id,
            requestID: request.id,
            idempotencyKey: "loaded",
            response: { kind: "approval", choiceID: "once" },
          }, call()),
          { status: "accepted" },
        );
        assertEquals((await sessions.list(undefined, call())).items.length, 2);
        await bounded("native turn", environment.nativeEnd(), 12000);
        const { session } = await sessions.get(id, call());
        assertEquals(
          session?.activity.work,
          "active",
          "The adapter kept reading its event stream",
        );
        assertEquals([sink.seq - events.length, events.length], [1, since]);
      } finally {
        resume();
      }
      assertEquals((await observe("turn.ended")).outcome, "completed");
      const order = events.slice(since).map((event) => event.type);
      assertEquals(
        order.filter((type) => type !== "task.upsert"),
        ["session.upsert", "request.resolved", "task.ended", "turn.ended"],
      );
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 isolates bad SSE frames and failed re-watches, and receives child permissions",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode SSE isolation", async () => {
      const failedWatches = new Set<string>();
      const tap = sseTap((request, forward) => {
        if (failedWatches.has(new URL(request.url).pathname)) {
          return Promise.resolve(
            new Response("Watch unavailable", { status: 503 }),
          );
        }
        return forward();
      });
      const { instance, call, observe, events } = await openObserved(
        "lifecycle",
        tap.intercept,
      );
      const { sessions, transcripts } = instance;
      assert(sessions.create && transcripts?.watch);
      const a = (await sessions.create({}, call())).session.id;
      const b = (await sessions.create({}, call())).session.id;
      await transcripts.watch(a, call());
      await transcripts.watch(b, call());
      const index = events.length;
      tap.raw("[invalid-json");
      tap.emit("permission.asked", { sessionID: a });
      const child = "untracked-child";
      tap.emit("permission.asked", {
        sessionID: child,
        id: "child-offer",
        action: "fixture",
      });
      const childOffer = await observe("request.upsert", (event) =>
        event.request.sessionID === child);
      assertEquals(childOffer.request.id, "child-offer" as RequestID);
      assertEquals(
        events.slice(index).filter((event) =>
          event.type === "transcript.invalid"
        )
          .map((event) => event.sessionID),
        [a],
      );
      const unfinished = {
        sessionID: child,
        assistantMessageID: "child-message",
        id: "child-tool",
      };
      tap.emit("session.tool.input.started", {
        ...unfinished,
        name: "fixture",
      });
      tap.emit("session.tool.called", { ...unfinished, input: {} });
      const { task } = await observe(
        "task.upsert",
        (event) => event.task.sessionID === child,
      );
      assertEquals([task.title, task.lifetime], ["fixture", "runtime"]);
      tap.emit("session.execution.interrupted", { sessionID: child });
      assertEquals(
        (await observe("task.ended", (event) => event.taskID === task.id))
          .status,
        "interrupted",
      );
      failedWatches.add(`/api/session/${a}/message`);
      const reconnect = events.length;
      tap.disconnect();
      await observe(
        "transcript.reset",
        (event) => event.sessionID === b,
        reconnect,
      );
      await observe(
        "status",
        (event) => event.state === "connected",
        reconnect,
      );
      assertEquals(tap.connections, 2);
      assert(
        !events.slice(reconnect).some((event) =>
          event.type === "runtime.restarted"
        ),
      );
      assert(
        !events.slice(reconnect).some((event) =>
          event.type === "transcript.reset" && event.sessionID === a
        ),
      );
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 reserves permission replies and fences stale inventory reads",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode permissions", async () => {
      const inventory = Promise.withResolvers<void>();
      const releasePoll = Promise.withResolvers<void>();
      let holdPoll = false;
      let replies = 0;
      const intercept: Intercept = async (request, forward) => {
        const { pathname } = new URL(request.url);
        const result = await forward();
        if (pathname.endsWith("/reply")) replies++;
        if (!holdPoll || !pathname.endsWith("/permission")) return result;
        const stale = await result.text();
        inventory.resolve();
        await releasePoll.promise;
        return new Response(stale, {
          status: result.status,
          headers: result.headers,
        });
      };
      const { instance, call, observe, prompt, events } = await openObserved(
        "approval",
        intercept,
      );
      const { sessions, requests, turns, transcripts } = instance;
      assert(
        sessions.create && requests && turns?.send &&
          transcripts?.watch,
      );
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      await turns.send(makePrompt(id, prompt!), call());
      const { request } = await observe("request.upsert");
      const input = {
        sessionID: id,
        requestID: request.id,
        response: { kind: "approval" as const, choiceID: "once" },
        idempotencyKey: "first",
      };
      holdPoll = true;
      const listed = requests.list(id, call());
      void listed.catch(() => {});
      const fenced = Promise.withResolvers<void>();
      const releaseReply = Promise.withResolvers<void>();
      try {
        await bounded("stale permission inventory", inventory.promise);
        const reply = requests.reply(
          input,
          call(() => {
            fenced.resolve();
            return releaseReply.promise;
          }),
        );
        void reply.catch(() => {});
        await bounded("reply reserved", fenced.promise);
        await assertRejects(
          () => requests.reply({ ...input, idempotencyKey: "second" }, call()),
          AdapterError,
        );
        releaseReply.resolve();
        assertEquals(await reply, { status: "accepted" });
        await observe("request.resolved", (event) =>
          event.requestID === request.id);
        releasePoll.resolve();
        const inventoryPull = await listed;
        assertEquals(inventoryPull.items, []);
        // This start's events are numbered from 1 in the order they came.
        const resolved = events.findIndex((event) =>
          event.type === "request.resolved"
        ) + 1;
        assert(
          inventoryPull.asOf < resolved,
          "The inventory claims to cover a reply made while it was read",
        );
        assertEquals(replies, 1);
        const part = await observe("part.final", (event) =>
          event.part.kind === "tool" && event.part.status === "failed");
        assert(part.part.kind === "tool");
        assertEquals(part.part.error, "exit code 7");
        assertEquals((await observe("task.ended")).status, "failed");
      } finally {
        releaseReply.resolve();
        releasePoll.resolve();
      }
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 keeps a permission of another directory in the list of all requests",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode permission directories", async () => {
      const { instance, call, observe, prompt, events, settings } =
        await openObserved("approval");
      const { sessions, requests, turns } = instance;
      assert(sessions.create && requests && turns?.send && turns.abort);
      const elsewhere = `${settings.cwd}-elsewhere`;
      await Deno.mkdir(elsewhere);
      const { session: { id, workspace } } = await sessions.create(
        { workspace: elsewhere as WorkspaceRef },
        call(),
      );
      assertEquals(workspace, elsewhere as WorkspaceRef);
      await turns.send(makePrompt(id, prompt!), call());
      const { request } = await observe("request.upsert");
      const all = await requests.list(undefined, call());
      assertEquals(all.items.map((item) => item.id), [request.id]);
      assertEquals(all.authority, "partial");
      assert(!events.some((event) => event.type === "request.resolved"));
      const own = await requests.list(id, call());
      assertEquals(own.items.map((item) => item.id), [request.id]);
      assertEquals(own.authority, "complete");
      await turns.abort({ sessionID: id }, call());
      await observe("turn.ended", (event) => event.sessionID === id);
    }),
});

Deno.test({
  name: "OpenCode 2.5.1 recovers turns and permissions missed in an SSE gap",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode SSE gap recovery", async () => {
      const reconnect = Promise.withResolvers<void>();
      const missed = Promise.withResolvers<RequestID>();
      void missed.promise.catch(() => {});
      const monitor = new AbortController();
      let completeSession: SessionID;
      let permissionSession: SessionID;
      let terminal = false;
      let permission: RequestID | undefined;
      let subscribed = false;
      const tap = sseTap(async (request, forward) => {
        if (new URL(request.url).pathname !== "/api/event") return forward();
        if (subscribed) {
          await reconnect.promise;
          return forward();
        }
        subscribed = true;
        const response = await forward(monitor.signal);
        const feed = response.clone();
        assert(feed.body);
        // The monitor owns this native stream: it outlives the adapter's
        // subscription, so the re-subscribe can wait for the missed frames.
        void lines(feed.body, (line) => {
          if (!line.startsWith("data:")) return;
          const frame = JSON.parse(line.slice(5)) as NativeEvent;
          if (
            frame.type === "session.execution.succeeded" &&
            frame.data.sessionID === completeSession
          ) terminal = true;
          if (
            frame.type === "permission.asked" &&
            frame.data.sessionID === permissionSession
          ) permission = frame.data.id as RequestID;
          if (terminal && permission) missed.resolve(permission);
        }, monitor.signal).catch(missed.reject);
        return response;
      });
      const { instance, settings, provider, call, observe, events } =
        await openObserved("lifecycle", tap.intercept);
      const { sessions, turns, requests } = instance;
      const cwd = settings.cwd;
      assert(typeof cwd === "string" && sessions.create && turns?.send);
      assert(requests?.reply);
      const releaseFile = `${cwd}/reconnect-release`;
      const completePrompt = "Finish the tool while disconnected";
      const permissionPrompt = "Ask about the tool while disconnected";
      provider.queue({
        forPrompt: completePrompt,
        tool: {
          name: "shell",
          input: {
            command:
              "while [ ! -f reconnect-release ]; do sleep 0.02; done; exit 7",
            workdir: cwd,
          },
        },
      }, { forPrompt: completePrompt, chunks: ["Tool finished."] });
      const gate = provider.queueHeldStart({
        forPrompt: permissionPrompt,
        tool: {
          name: "shell",
          input: { command: "printf allowed", workdir: cwd },
        },
      });
      provider.queue({
        forPrompt: permissionPrompt,
        chunks: ["Tool allowed."],
      });
      function approve(sessionID: SessionID, requestID: RequestID) {
        return requests!.reply({
          sessionID,
          requestID,
          idempotencyKey: requestID,
          response: { kind: "approval", choiceID: "once" },
        }, call());
      }
      try {
        completeSession = (await sessions.create({}, call())).session.id;
        permissionSession = (await sessions.create({}, call())).session.id;
        const first = await turns.send(
          makePrompt(completeSession, completePrompt),
          call(),
        );
        const { request: initial } = await observe(
          "request.upsert",
          (event) => event.request.sessionID === completeSession,
        );
        await approve(completeSession, initial.id);
        const { task } = await observe(
          "task.upsert",
          (event) => event.task.sessionID === completeSession,
        );
        const second = await turns.send(
          makePrompt(permissionSession, permissionPrompt),
          call(),
        );
        const gap = events.length;
        tap.disconnect();
        await observe("status", (event) => event.state === "reconnecting", gap);
        gate.release();
        await Deno.writeTextFile(releaseFile, "");
        const requestID = await bounded(
          "native frames during SSE gap",
          missed.promise,
        );
        assert(
          !events.slice(gap).some((event) =>
            event.type === "turn.ended" || event.type === "request.upsert" ||
            event.type === "task.ended"
          ),
        );
        reconnect.resolve();
        await observe("status", (event) => event.state === "connected", gap);
        const recovered = events.slice(gap);
        assertEquals(tap.connections, 2);
        assert(!recovered.some((event) => event.type === "runtime.restarted"));
        const ended = recovered.find((event) =>
          event.type === "turn.ended" && event.turnID === first.turnID
        );
        assert(
          ended?.type === "turn.ended",
          "Reconnect did not end the missed turn",
        );
        assertEquals(ended.outcome, "completed");
        const taskEnd = recovered.find((event) =>
          event.type === "task.ended" && event.taskID === task.id
        );
        assert(
          taskEnd?.type === "task.ended",
          "Reconnect left the tool task open",
        );
        assertEquals(taskEnd.status, "failed");
        const offer = recovered.find((event) =>
          event.type === "request.upsert" && event.request.id === requestID
        );
        assert(
          offer?.type === "request.upsert",
          "Reconnect missed the pending permission",
        );
        assertEquals(offer.request.sessionID, permissionSession);
        assertEquals(await approve(permissionSession, requestID), {
          status: "accepted",
        });
        await observe("turn.ended", (event) => event.turnID === second.turnID);
        const next = await turns.send(
          makePrompt(completeSession, "Prompt after SSE recovery"),
          call(),
        );
        assertEquals(
          (await observe("turn.ended", (event) => event.turnID === next.turnID))
            .outcome,
          "completed",
        );
      } finally {
        reconnect.resolve();
        monitor.abort();
        gate.release();
        await Deno.writeTextFile(releaseFile, "");
      }
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 ignores a foreign turn end before admission and rechecks a suspended reply",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode execution and reply fences", async () => {
      let replies = 0;
      const tap = sseTap((request, forward) => {
        if (new URL(request.url).pathname.endsWith("/reply")) replies++;
        return forward();
      });
      const { instance, call, observe, prompt } = await openObserved(
        "approval",
        tap.intercept,
      );
      const { sessions, requests, turns } = instance;
      assert(sessions.create && turns?.send && requests?.reply);
      const { session: { id } } = await sessions.create({}, call());
      await turns.send(
        makePrompt(id, prompt!),
        call(async () => {
          tap.emit("session.execution.succeeded", { sessionID: id });
          tap.emit("permission.asked", {
            sessionID: "sentinel-child",
            id: "sentinel",
          });
          await observe(
            "request.upsert",
            (event) => event.request.sessionID === "sentinel-child",
          );
        }),
      );
      const { request } = await observe("request.upsert", (event) =>
        event.request.sessionID === id);
      const receipt = await requests.reply(
        {
          sessionID: id,
          requestID: request.id,
          idempotencyKey: "fixture",
          response: { kind: "approval", choiceID: "once" },
        },
        call(async () => {
          tap.emit("permission.replied", {
            sessionID: id,
            requestID: request.id,
          });
          await observe(
            "request.resolved",
            (event) =>
              event.requestID === request.id,
          );
        }),
      );
      assertEquals([receipt, replies], [{ status: "already-resolved" }, 0]);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 reports short-page authority, normalized read failures, and unsupported options",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode adapter errors", async () => {
      let inject = "";
      const { instance, call, observe } = await openObserved(
        "lifecycle",
        (request, forward) => {
          if (
            request.method !== "GET" ||
            !new URL(request.url).pathname.endsWith("/message")
          ) {
            return forward();
          }
          if (inject === "429") {
            return Promise.resolve(
              new Response("Busy", {
                status: 429,
                headers: { "retry-after": "2" },
              }),
            );
          }
          if (inject === "decode") {
            return Promise.resolve(Response.json({ data: [{}] }));
          }
          return forward();
        },
      );
      const { sessions, turns } = instance;
      assert(sessions.create && turns?.send);
      const { session: { id } } = await sessions.create({}, call());
      const admission = await turns.send(
        makePrompt(id, "Nonempty history page"),
        call(),
      );
      await observe("turn.ended", (event) => event.turnID === admission.turnID);
      const list = await sessions.list(undefined, call());
      const page = await sessions.messages({ sessionID: id }, call());
      assert(page.items.some((message) => message.role === "user"));
      assertEquals([list.authority, page.authority, page.coverage], [
        "complete",
        "complete",
        "complete",
      ]);
      await sessions.create({}, call());
      const newest = await sessions.list({ limit: 1 }, call());
      const rest = await sessions.list(
        { limit: 5, cursor: newest.nextCursor },
        call(),
      );
      assertEquals(rest.nextCursor, undefined);
      assertEquals([newest.authority, rest.authority], ["partial", "partial"]);
      inject = "429";
      const rateLimit = await assertRejects(
        () => sessions.messages({ sessionID: id }, call()),
        AdapterError,
      );
      assertEquals([
        rateLimit.category,
        rateLimit.effect,
        rateLimit.retryAfterMs,
      ], ["rate-limit", "none", 2000]);
      inject = "decode";
      await assertRejects(
        () => sessions.messages({ sessionID: id }, call()),
        AdapterError,
      );
      const fence = () =>
        Promise.reject(new Error("Unsupported options crossed the fence"));
      for (
        const action of [
          async () =>
            await sessions.create!({ options: { mode: "plan" } }, call(fence)),
          () =>
            turns.send({
              ...makePrompt(id, "Unsupported"),
              options: { mode: "plan" },
            }, call(fence)),
        ]
      ) {
        const error = await assertRejects(action, AdapterError);
        assertEquals([error.category, error.effect], ["unsupported", "none"]);
      }
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 abort suspended at the fence cannot interrupt a replacement turn",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode abort fence", async () => {
      let nativeInterrupts = 0;
      const { instance, provider, call, observe } = await openObserved(
        "lifecycle",
        (request, forward) => {
          if (new URL(request.url).pathname.endsWith("/interrupt")) {
            nativeInterrupts++;
          }
          return forward();
        },
      );
      const { turns, sessions, transcripts } = instance;
      assert(
        turns?.abort && sessions.create && transcripts?.watch,
      );
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      const a = provider.queueHeld({
        forPrompt: "First abort race turn",
        chunks: ["first"],
      });
      const b = provider.queueHeld({
        forPrompt: "Second abort race turn",
        chunks: ["second"],
      });
      const firstTurn = await turns.send(
        makePrompt(id, "First abort race turn"),
        call(),
      );
      await observe("part.delta", (event) => event.text === "first");
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const abort = turns.abort(
        { sessionID: id, turnID: firstTurn.turnID },
        call(() => {
          reached.resolve();
          return resume.promise;
        }),
      );
      try {
        await bounded("abort reached fence", reached.promise);
        a.release();
        await observe(
          "turn.ended",
          (event) => event.turnID === firstTurn.turnID,
        );
        const second = await turns.send(
          makePrompt(id, "Second abort race turn"),
          call(),
        );
        assert(second.turnID);
        await observe("part.delta", (event) => event.text === "second");
        resume.resolve();
        assertEquals(await abort, { confirmed: false });
        assertEquals(nativeInterrupts, 0);
        assertEquals(
          (await sessions.get(id, call())).session?.activity.activeTurnIDs,
          [second.turnID],
        );
        b.release();
        assertEquals(
          (await observe(
            "turn.ended",
            (event) => event.turnID === second.turnID,
          )).outcome,
          "completed",
        );
      } finally {
        resume.resolve();
        await abort.catch(() => {});
      }
    }),
});

/** Talks to the native server as a client OTK knows nothing about. */
async function openForeignClient() {
  let native: { origin: string; headers: Headers } | undefined;
  const observed = await openObserved("lifecycle", (request, forward) => {
    native ??= {
      origin: new URL(request.url).origin,
      headers: new Headers({
        authorization: request.headers.get("authorization") ?? "",
        "content-type": "application/json",
      }),
    };
    return forward();
  });
  assert(native);
  const { origin, headers } = native;
  async function request(path: string, body?: Record<string, unknown>) {
    const response = await fetch(`${origin}/api/session/${path}`, {
      headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    assert(response.ok, text);
    return parseJsonRecord(JSON.parse(text)).data;
  }
  return {
    ...observed,
    /** With a correlation the prompt looks like one OTK sent before. */
    prompt: (
      id: SessionID,
      text: string,
      delivery: string,
      correlation?: CorrelationID,
    ) =>
      request(`${id}/prompt`, {
        text,
        delivery,
        ...(correlation
          ? { metadata: { "otk.adapter.correlation": correlation } }
          : {}),
      }),
    inbox: (id: SessionID) => request(`${id}/inbox`),
  };
}

Deno.test({
  name:
    "OpenCode 2.5.1 keeps a queued prompt it finds again as its turn until that ends",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode recovered queued prompt", async () => {
      const { instance, provider, call, observe, events, prompt } =
        await openForeignClient();
      const { turns, sessions, transcripts } = instance;
      assert(turns && sessions.create && transcripts);
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      const running = provider.queueHeld({
        forPrompt: "Foreign turn",
        chunks: ["held"],
      });
      await prompt(id, "Foreign turn", "queue");
      await observe("part.delta", (event) => event.text === "held");
      const own = makePrompt(id, "Sent before this start");
      await prompt(id, "Sent before this start", "queue", own.correlation);
      const { turnID } = await turns.send(own, call());
      assert(turnID);
      assertEquals(
        (await sessions.get(id, call())).session?.activity.activeTurnIDs,
        [turnID],
      );
      running.release();
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === turnID))
          .outcome,
        "completed",
      );
      assertEquals(
        events.filter((event) => event.type === "turn.started").length,
        1,
      );
      const next = await turns.send(makePrompt(id, "Runs normally"), call());
      await observe("turn.ended", (event) => event.turnID === next.turnID);
    }),
});

Deno.test({
  name: "OpenCode 2.5.1 receives file and image parts with the prompt",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode prompt parts", async () => {
      const { instance, settings, provider, call, observe } =
        await openObserved("lifecycle");
      const { turns, sessions, transcripts } = instance;
      assert(turns && sessions.create && transcripts);
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      const path = `${settings.cwd}/note one.txt`;
      await Deno.writeTextFile(path, "Attached fixture note");
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      const sent = await turns.send({
        ...makePrompt(id, "Read the attachments"),
        parts: [
          { kind: "text", text: "Read the attachments" },
          { kind: "file", path },
          { kind: "image", mime: "image/png", dataBase64: png },
        ],
      }, call());
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === sent.turnID))
          .outcome,
        "completed",
      );
      const { items } = await sessions.messages({ sessionID: id }, call());
      const parts = items.find((message) => message.role === "user")?.parts
        .map((part) =>
          part.kind === "file"
            ? [part.name, part.mime, part.uri?.split(",")[1]]
            : part.kind === "text"
            ? part.text
            : part.kind
        );
      assertEquals(parts, [
        "Read the attachments",
        ["note one.txt", "text/plain", btoa("Attached fixture note")],
        [undefined, "image/png", png],
      ]);
      assert(
        JSON.stringify(provider.requests).includes("Attached fixture note"),
        "The model did not receive the attached file",
      );
    }),
});

Deno.test({
  name: "OpenCode 2.5.1 abort clears prompts queued by another client",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode queue clearing", async () => {
      const { instance, provider, call, observe, prompt, inbox } =
        await openForeignClient();
      const { turns, sessions, transcripts } = instance;
      assert(turns?.abort && sessions.create && transcripts);
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      provider.queueHeld({ forPrompt: "Held turn", chunks: ["held"] });
      const turn = await turns.send(makePrompt(id, "Held turn"), call());
      await observe("part.delta", (event) => event.text === "held");
      for (const delivery of ["queue", "steer"]) {
        await prompt(id, `Foreign ${delivery}`, delivery);
      }
      const waiting = await inbox(id);
      assert(Array.isArray(waiting));
      assertEquals(waiting.length, 2);
      assertEquals(
        await turns.abort(
          { sessionID: id, turnID: turn.turnID, clearQueued: true },
          call(),
        ),
        { confirmed: true, remainingQueued: [] },
      );
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === turn.turnID))
          .outcome,
        "interrupted",
      );
      for (const item of waiting) {
        await observe("message.remove", (event) => event.messageID === item.id);
      }
      assertEquals(await inbox(id), []);
      const { items } = await sessions.messages({ sessionID: id }, call());
      assertEquals(
        items.filter((message) => message.role === "user").length,
        1,
      );
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 reports its own queued prompt as withdrawn once cleared",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode queued prompt withdrawal", async () => {
      const { instance, provider, call, observe, prompt } =
        await openForeignClient();
      const { turns, sessions, transcripts } = instance;
      assert(turns?.abort && turns.lookup && sessions.create && transcripts);
      const { session: { id } } = await sessions.create({}, call());
      await transcripts.watch(id, call());
      provider.queueHeld({ forPrompt: "Foreign turn", chunks: ["held"] });
      await prompt(id, "Foreign turn", "queue");
      await observe("part.delta", (event) => event.text === "held");
      const own = makePrompt(id, "Waits behind the foreign turn");
      const { turnID, messageID } = await turns.send(own, call());
      assertEquals(await turns.lookup(id, own.correlation, call()), {
        status: "queued",
        turnID,
        messageID,
      });
      assertEquals(
        await turns.abort({ sessionID: id, turnID, clearQueued: true }, call()),
        { confirmed: true, remainingQueued: [] },
      );
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === turnID))
          .outcome,
        "interrupted",
      );
      assertEquals(await turns.lookup(id, own.correlation, call()), {
        status: "withdrawn",
        turnID,
        messageID,
      });
      const next = await turns.send(makePrompt(id, "Runs normally"), call());
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === next.turnID))
          .outcome,
        "completed",
      );
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 clears definitively absent 5xx prompts and accepts the next prompt",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode rejected POST", async () => {
      let fail = 2;
      let prompts = 0;
      const { instance, call, observe } = await openObserved(
        "lifecycle",
        (request, forward) => {
          if (
            request.method === "POST" &&
            new URL(request.url).pathname.endsWith("/prompt")
          ) {
            prompts++;
            if (fail-- > 0) {
              return Promise.resolve(
                new Response("Not written", { status: 503 }),
              );
            }
          }
          return forward();
        },
      );
      const { turns, sessions } = instance;
      assert(turns && turns.lookup && sessions.create);
      const { session: { id } } = await sessions.create({}, call());
      const a = makePrompt(id, "Read reconciliation");
      await assertRejects(() => turns.send(a, call()), AdapterError);
      assertEquals(await turns.lookup(id, a.correlation, call()), {
        status: "lost",
      });
      const b = makePrompt(id, "Retry reconciliation");
      await assertRejects(() => turns.send(b, call()), AdapterError);
      const retried = await turns.send(b, call());
      assertEquals([retried.disposition, prompts], ["started", 3]);
      await observe("turn.ended", (event) => event.turnID === retried.turnID);
      const next = await turns.send(
        makePrompt(id, "Replacement after failed POST"),
        call(),
      );
      assertEquals(
        (await observe("turn.ended", (event) => event.turnID === next.turnID))
          .outcome,
        "completed",
      );
      assertEquals(
        (await sessions.messages({ sessionID: id }, call())).items.filter(
          (message) => message.role === "user",
        ).length,
        2,
      );
    }),
});

for (const loss of ["transport disconnect", "caller abort"] as const) {
  Deno.test({
    name: `OpenCode 2.5.1 keeps admission unknown after ${loss}`,
    ignore: !binary,
    fn: () =>
      withResources(`OpenCode ${loss}`, async () => {
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const { instance, call } = await openObserved(
          "lifecycle",
          async (request, forward) => {
            if (
              request.method !== "POST" ||
              !new URL(request.url).pathname.endsWith("/prompt")
            ) return forward();
            reached.resolve();
            if (loss === "caller abort") {
              await release.promise;
              return new Response(null, { status: 204 });
            }
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("Fixture disconnected the POST"));
                },
              }),
            );
          },
        );
        const { sessions, turns } = instance;
        assert(sessions.create && turns && turns.lookup);
        const { session: { id } } = await sessions.create({}, call());
        const input = makePrompt(id, "Unconfirmed admission");
        const abort = new AbortController();
        const write = call();
        const sent = turns.send(input, {
          ...write,
          signal: AbortSignal.any([write.signal, abort.signal]),
        });
        const rejected = assertRejects(() => sent, AdapterError);
        try {
          await bounded("POST crossed the write fence", reached.promise);
          if (loss === "caller abort") abort.abort();
          const error = await rejected;
          assertEquals([error.code, error.effect], [
            "native-write-unconfirmed",
            "uncertain",
          ]);
          assertEquals(await turns.lookup(id, input.correlation, call()), {
            status: "unknown",
          });
        } finally {
          release.resolve();
          await rejected.catch(() => {});
        }
      }),
  });
}

Deno.test("OpenCode events map to observed hooks once per occurrence", () => {
  const observer = new HookObserver();
  const sessionID = "ses_1";
  const observe = (type: string, data: Row = {}) => {
    const native = observer.observe({ type, data: { sessionID, ...data } });
    return native && JSON.parse(JSON.stringify([native.hook, native.subject]));
  };
  assertEquals(
    [
      observe("session.created", { title: "New", parentID: "ses_0" }),
      observe("session.forked", { parentID: "ses_0" }),
      observe("session.archived"),
      observe("session.deleted"),
      observe("session.compaction.started", { reason: "auto" }),
      observe("session.compaction.ended", { reason: "auto", text: "Short" }),
      observe("session.execution.failed"),
    ],
    [
      ["session.start", {
        sessionID,
        payload: { origin: "new", title: "New", parentSessionID: "ses_0" },
      }],
      ["session.start", {
        sessionID,
        payload: { origin: "fork", parentSessionID: "ses_0" },
      }],
      ["session.end", { sessionID, payload: { reason: "archived" } }],
      ["session.end", { sessionID, payload: { reason: "deleted" } }],
      ["context.compact", {
        sessionID,
        payload: { phase: "before", trigger: "auto" },
      }],
      ["context.compact", {
        sessionID,
        payload: { phase: "after", trigger: "auto", summary: "Short" },
      }],
      ["turn.stop", {
        sessionID,
        stopHookActive: false,
        payload: { outcome: "failed" },
      }],
    ],
  );
  const call = { id: "call_1", assistantMessageID: "msg_1" };
  assertEquals(
    observe("session.tool.input.started", { ...call, name: "shell" }),
    undefined,
  );
  const known = {
    tool: "shell",
    callID: "call_1",
    messageID: "msg_1",
    input: { command: "ls" },
  };
  assertEquals(
    observe("session.tool.called", { ...call, input: known.input }),
    ["tool.before", { sessionID, payload: known }],
  );
  assertEquals(
    observe("session.tool.failed", { ...call, error: { message: "No" } }),
    ["tool.after", {
      sessionID,
      payload: { ...known, status: "failed", output: "", error: "No" },
    }],
  );
  const job = (status: string, started = 1) =>
    observe("experimental.job.updated", {
      sessionID: undefined,
      info: {
        kind: "subagent",
        id: "job_1",
        sessionID,
        childSessionID: "ses_2",
        agent: "general",
        status,
        time: { started },
      },
    });
  const subagent = {
    agentID: "job_1",
    agentType: "general",
    childSessionID: "ses_2",
    startedAt: 1,
  };
  assertEquals([job("running"), job("running"), job("error"), job("error")], [
    ["subagent.start", { sessionID, payload: subagent }],
    undefined,
    ["subagent.stop", {
      sessionID,
      stopHookActive: false,
      payload: { ...subagent, status: "failed" },
    }],
    undefined,
  ]);
  assertEquals(job("running", 2)[0], "subagent.start");
  assertEquals(
    observe("experimental.job.updated", {
      info: { kind: "shell", id: "job_2", sessionID, status: "running" },
    }),
    undefined,
  );
});

const approvalHook = "approval.before";

/** A session whose approvals the test decides through the hook. */
async function openHooked(
  intercept?: Intercept,
  onError: "fail-open" | "fail-closed" = "fail-closed",
) {
  const hooks = recordingHooks(approvalHook);
  const observed = await openObserved(
    "hook-approval",
    intercept,
    undefined,
    hooks.host,
  );
  const { instance, call, gatedTool } = observed;
  assert(instance.hooks?.configure && instance.sessions.create && gatedTool);
  const policy = { timeoutMs: 20000, onError };
  await instance.hooks.configure([{ hook: approvalHook, policy }], call());
  const { session: { id } } = await instance.sessions.create({}, call());
  /** Sends a prompt whose tool needs an approval, and awaits the question. */
  async function ask() {
    const index = hooks.named(approvalHook).length;
    const { turnID } = await instance.turns!.send(
      makePrompt(id, gatedTool!("allowed")),
      call(),
    );
    const question = await hooks.question(approvalHook, index);
    const requestID = question.invocation.payload.requestID as RequestID;
    const resolved = () =>
      observed.observe(
        "request.resolved",
        (event) => event.requestID === requestID,
      );
    const ended = () =>
      observed.observe("turn.ended", (event) => event.turnID === turnID);
    return { question, requestID, turnID, resolved, ended };
  }
  return { ...observed, hooks, id, ask };
}

Deno.test({
  name:
    "OpenCode 2.5.1 runs an allowed tool once, never a denied one, and saves no permission",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode hook decisions", async () => {
      const env = await openHooked();
      const { id, native, toolRuns, savedApprovals, provider } = env;
      const path = `/api/session/${id}`;
      const pending = () => native("GET", `${path}/permission`);
      const allowed = await env.ask();
      const { payload, turnID } = allowed.question.invocation;
      assertEquals(turnID, allowed.turnID);
      assertEquals(
        [payload.action, payload.tool, payload.automation, payload.detail],
        ["shell", "shell", "allowed", ["printf x >> allowed-runs"]],
      );
      assertEquals(typeof payload.callID, "string");
      assertEquals([(await pending() as Row[]).length, await toolRuns!()], [
        1,
        0,
      ]);
      allowed.question.answer({ action: "allow" });
      assertEquals((await allowed.resolved()).reason, "Allowed");
      await allowed.ended();
      assertEquals([await pending(), await toolRuns!()], [[], 1]);

      const denied = await env.ask();
      denied.question.answer({ action: "deny", reason: "Only once a day" });
      assertEquals((await denied.resolved()).reason, "Denied: Only once a day");
      assertEquals((await denied.ended()).outcome, "completed");
      assertEquals([await pending(), await toolRuns!()], [[], 1]);
      assertEquals(await savedApprovals!(), 0);
      const messages = await native("GET", `${path}/message?limit=50`);
      assert(Array.isArray(messages));
      const states = messages.flatMap((message) =>
        Array.isArray(message.content) ? message.content : []
      ).filter((part) => part.type === "tool").map((part) => part.state.status);
      assertEquals(states.toSorted(), ["completed", "error"]);
      assert(
        JSON.stringify(provider.requests.at(-1)).includes("Only once a day"),
        "The model was not told why",
      );
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 leaves a request to the user when a hook's reply does not arrive",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode lost hook replies", async () => {
      let fault: "before" | "after" | undefined;
      const env = await openHooked(async (request, forward) => {
        if (!fault || !new URL(request.url).pathname.endsWith("/reply")) {
          return await forward();
        }
        if (fault === "after") await (await forward()).body?.cancel();
        fault = undefined;
        return new Response("Fixture lost the reply", { status: 503 });
      });
      const { instance, call, id, observe, toolRuns } = env;
      const lost = await env.ask();
      fault = "after";
      lost.question.answer({ action: "allow" });
      assertEquals((await lost.resolved()).by, "hook");
      await lost.ended();
      assertEquals(await toolRuns!(), 1);

      const unsent = await env.ask();
      fault = "before";
      unsent.question.answer({ action: "allow" });
      const { request } = await observe("request.upsert", (event) =>
        event.request.id === unsent.requestID);
      const { items } = await instance.requests!.list(id, call());
      assertEquals(items, [request]);
      assertEquals(await toolRuns!(), 1);
      await instance.requests!.reply({
        sessionID: id,
        requestID: request.id,
        idempotencyKey: "user",
        response: { kind: "dismiss" },
      }, call());
      assert((await unsent.resolved()).by !== "hook");
      await unsent.ended();
      assertEquals(env.hooks.named(approvalHook).length, 2);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 asks the hook about a permission its event stream did not tell",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode missed permission event", async () => {
      const env = await openHooked(async (request, forward) => {
        const response = await forward();
        if (new URL(request.url).pathname !== "/api/event" || !response.body) {
          return response;
        }
        const hidden = response.body.pipeThrough(new TextDecoderStream())
          .pipeThrough(
            new TransformStream<string, string>({
              transform: (chunk, controller) =>
                controller.enqueue(
                  chunk.replaceAll('"permission.asked"', '"permission.hidden"'),
                ),
            }),
          ).pipeThrough(new TextEncoderStream());
        return new Response(hidden, response);
      });
      const { instance, call, id, hooks, events } = env;
      await instance.turns!.send(
        makePrompt(id, env.gatedTool!("allowed")),
        call(),
      );
      const listed = async () => {
        while (!hooks.named(approvalHook).length) {
          assertEquals((await instance.requests!.list(id, call())).items, []);
        }
      };
      await bounded("listed permission", listed(), 12000);
      const again = await instance.requests!.list(id, call());
      assertEquals([again.items, again.authority], [[], "partial"]);
      assertEquals(hooks.named(approvalHook).length, 1);
      assert(!events.some((event) => event.type === "request.upsert"));
      (await hooks.question(approvalHook)).answer({
        action: "deny",
        reason: "Missed",
      });
      assertEquals((await env.observe("request.resolved")).by, "hook");
      await env.observe("turn.ended");
      const after = await instance.requests!.list(id, call());
      assertEquals([after.items, after.authority], [[], "complete"]);
      assertEquals(await env.toolRuns!(), 0);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 drops the hook of a permission that another client approved",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode hook overtaken by a client", async () => {
      const env = await openHooked();
      const { question, requestID, resolved, ended } = await env.ask();
      await env.native(
        "POST",
        `/api/session/${env.id}/permission/${requestID}/reply`,
        { decision: "once" },
      );
      assertEquals((await resolved()).by, "native");
      assert(question.signal.aborted);
      question.answer({ action: "deny", reason: "Too late" });
      assertEquals((await ended()).outcome, "completed");
      assertEquals([env.approvalReplies!(), await env.toolRuns!()], [0, 1]);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 asks the user when an abort with an open hook interrupts nothing",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode unconfirmed abort", async () => {
      const env = await openHooked(async (request, forward) => {
        if (!new URL(request.url).pathname.endsWith("/interrupt")) {
          return await forward();
        }
        return Response.json({ interrupted: false });
      });
      const { instance, call, id, observe } = env;
      const { question, requestID, turnID, resolved, ended } = await env.ask();
      assertEquals(
        await instance.turns!.abort!({ sessionID: id, turnID }, call()),
        { confirmed: false },
      );
      assert(question.signal.aborted);
      question.answer({ action: "allow" });
      const { request } = await observe("request.upsert");
      assertEquals(request.id, requestID);
      assertEquals([env.approvalReplies!(), await env.toolRuns!()], [0, 0]);
      await instance.requests!.reply({
        sessionID: id,
        requestID,
        idempotencyKey: "user",
        response: { kind: "approval", choiceID: "once" },
      }, call());
      assert((await resolved()).by !== "hook");
      await ended();
      assertEquals(await env.toolRuns!(), 1);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 expires a request whose server dies while its hook is open",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode crash with an open hook", async () => {
      const env = await openHooked();
      const { instance, call, id, observe, events } = env;
      const { question, requestID, resolved } = await env.ask();
      await env.restart!(instance, id, call());
      assertEquals((await resolved()).by, "expired");
      const restarted = await observe("runtime.restarted");
      await observe(
        "status",
        (event) => event.state === "connected",
        events.indexOf(restarted),
      );
      assert(question.signal.aborted);
      question.answer({ action: "allow" });
      assertEquals((await instance.requests!.list(id, call())).items, []);
      assertEquals(
        await instance.requests!.reply({
          sessionID: id,
          requestID,
          idempotencyKey: "late",
          response: { kind: "approval", choiceID: "once" },
        }, call()),
        { status: "expired" },
      );
      assertEquals([env.approvalReplies!(), await env.toolRuns!()], [0, 0]);
      assertEquals(env.hooks.named(approvalHook).length, 1);
    }),
});

Deno.test({
  name:
    "OpenCode 2.5.1 leaves a permission it does not understand to the user even if a hook allows it",
  ignore: !binary,
  fn: () =>
    withResources("OpenCode unknown permission", async () => {
      const tap = sseTap();
      const env = await openHooked(tap.intercept);
      const { hooks, id, observe } = env;
      tap.emit("permission.asked", { id: "per_odd", sessionID: id });
      const { invocation, answer } = await hooks.question(approvalHook);
      assertEquals(
        [invocation.payload.automation, invocation.payload.choices],
        ["human-only", []],
      );
      answer({ action: "allow" });
      assertEquals((await observe("request.upsert")).request.kind, "unknown");
      assertEquals(env.approvalReplies!(), 0);
    }),
});
