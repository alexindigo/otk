// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  Call,
  InstanceID,
  PipeInput,
  Process,
  SessionsReport,
  Storage,
  TranscriptReport,
} from "@otk/contract";
import { heldOperation } from "../../../core/held-transcript-input.ts";
import {
  type ContentOp,
  type HarnessSink,
  hostContractAdapter,
  TranscriptPublication,
} from "../../../tests/support/contract-host.ts";
import { AntigravityAdapter, registration } from "../adapter.ts";
import { AcpError, AcpPeer } from "../rpc.ts";
import { acpArgv } from "../profile.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { wrapTranscriptInvariants } from "./transcript-invariants.ts";

export const directory = "/guest/workspace";
export const home = "/guest/home";
export const id = ids.encode("fixture-session");
export const streamedPrompt = "Explain **this** literally";
export const nativeConfig = [
  {
    id: "selected-model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "fixture-base",
    options: [{ value: "fixture-base", name: "Fixture model" }],
  },
  {
    id: "selected-mode",
    name: "Agent",
    category: "mode",
    type: "select",
    currentValue: "ode",
    options: [{ value: "ode", name: "Ode" }],
  },
];
export const updateText = (sessionUpdate: string, text: string) => ({
  sessionUpdate,
  content: { type: "text", text },
});

export function fake(
  signedOut = false,
  options: {
    protocolVersion?: number;
    persistOnPrompt?: boolean;
    replayLiveUser?: boolean;
    replayTimestamps?: boolean;
    nextCursor?: unknown;
    extraModels?: string[];
    extraModes?: string[];
    initialModel?: string;
    thoughtLevelsByModel?: Record<
      string,
      { default: string; values: string[] }
    >;
    rejectThoughtLevel?: boolean;
    promptOutcome?: "succeeded" | "interrupted" | "failed";
    promptWithoutReply?: boolean;
    extraSessions?: unknown[];
    promptResponse?: (stopReason: string) => {
      stopReason: string;
      usage?: unknown;
    };
    beforeRequest?: (
      method: string,
      params: { sessionId?: string },
      server: {
        notify(params: unknown): Promise<void>;
        stray(line: string): Promise<void>;
      },
    ) => Promise<void>;
  } = {},
) {
  let created = false;
  let saved = false;
  let liveReplayText: string | undefined;
  let authOut = signedOut;
  let currentModel = options.initialModel ?? "fixture-base";
  let currentMode = "ode";
  let currentThought = options.thoughtLevelsByModel?.[currentModel]?.default;
  const currentConfig = () => {
    const modelOptions = [
      ...nativeConfig[0].options,
      ...(options.extraModels ?? []).map((value) => ({ value, name: value })),
    ];
    const modeOptions = [
      ...nativeConfig[1].options,
      ...(options.extraModes ?? []).map((value) => ({ value, name: value })),
    ];
    const thought = options.thoughtLevelsByModel?.[currentModel];
    return [
      {
        ...nativeConfig[0],
        currentValue: currentModel,
        options: modelOptions,
      },
      {
        ...nativeConfig[1],
        currentValue: currentMode,
        options: modeOptions,
      },
      ...(thought
        ? [{
          id: "thought_level",
          name: "Thought level",
          category: "thought_level",
          type: "select",
          currentValue: currentThought ?? thought.default,
          options: thought.values.map((value) => ({ value, name: value })),
        }]
        : []),
    ];
  };
  const methods: string[] = [], replies: unknown[] = [];
  const configCalls: { configId: string; value: string }[] = [];
  function promptResponse(stopReason: string) {
    return options.promptResponse?.(stopReason) ?? { stopReason };
  }
  let cancelled = Promise.withResolvers<void>();
  const publishPromptUpdate = Promise.withResolvers<void>();
  const finishPrompt = Promise.withResolvers<void>();
  let started = 0;
  function pipe(input: PipeInput, call: Call) {
    assertEquals(input, { argv: acpArgv(home) });
    const client = new TransformStream<Uint8Array, Uint8Array>();
    const server = new TransformStream<Uint8Array, Uint8Array>();
    const output = server.writable.getWriter();
    const sessionId = "fixture-session";
    const nativeOutput = new WritableStream<Uint8Array>({
      write: (chunk) => output.write(chunk),
      abort: (error) => output.abort(error),
    });
    const peer = new AcpPeer(client.readable, nativeOutput, {
      async request(method, raw) {
        methods.push(method);
        const params = raw as {
          sessionId?: string;
          cwd?: string;
          prompt?: { text: string }[];
        };
        function update(update: unknown) {
          return peer.notify("session/update", {
            sessionId: params.sessionId ?? sessionId,
            update,
          });
        }
        await options.beforeRequest?.(method, params, {
          notify: (params) => peer.notify("session/update", params),
          stray: (line) => output.write(new TextEncoder().encode(`${line}\n`)),
        });
        if (method === "initialize") {
          return {
            protocolVersion: options.protocolVersion ?? 1,
            agentInfo: { version: "fixture" },
            agentCapabilities: {
              loadSession: true,
              promptCapabilities: { image: true },
              sessionCapabilities: { list: {}, resume: {} },
            },
          };
        }
        if (authOut) throw new AcpError(-32000);
        switch (method) {
          case "session/new":
            assertEquals(params.cwd, directory);
            created = true;
            return { sessionId, configOptions: currentConfig() };
          case "session/set_config_option": {
            const set = raw as { configId: string; value: string };
            configCalls.push({ configId: set.configId, value: set.value });
            if (set.configId === "selected-mode") currentMode = set.value;
            if (set.configId === "selected-model") {
              currentModel = set.value;
              currentThought = options.thoughtLevelsByModel?.[currentModel]
                ?.default;
            }
            if (
              set.configId === "thought_level" && !options.rejectThoughtLevel
            ) {
              currentThought = set.value;
            }
            return { configOptions: currentConfig() };
          }
          case "session/list":
            return {
              sessions: [
                ...((options.persistOnPrompt ? saved : created)
                  ? [{ sessionId, cwd: directory, title: "Fixture" }]
                  : []),
                ...(options.extraSessions ?? []),
              ],
              nextCursor: options.nextCursor,
            };
          case "session/load":
            if (options.persistOnPrompt && !saved) throw new AcpError(-32002);
            if (saved) {
              await update({
                ...updateText("user_message_chunk", "Use the fixture tool"),
                ...(options.replayTimestamps && { timestamp: 1000 }),
              });
              await update({
                ...updateText("agent_message_chunk", "Fixture end"),
                ...(options.replayTimestamps && {
                  createdAt: "2026-12-21T02:00:00Z",
                }),
              });
              if (liveReplayText) {
                await update(updateText("user_message_chunk", liveReplayText));
              }
            }
            return { configOptions: currentConfig() };
          case "session/resume":
            return { configOptions: currentConfig() };
          case "session/prompt": {
            if (options.promptOutcome) {
              await publishPromptUpdate.promise;
              await update({
                sessionUpdate: "session_info_update",
                title: "Renamed while running",
                updatedAt: new Date(50).toISOString(),
              });
              if (!options.promptWithoutReply) {
                await update(updateText("agent_message_chunk", "Working"));
              }
              await finishPrompt.promise;
              if (options.promptOutcome === "failed") {
                throw new AcpError(-32603);
              }
              if (options.promptOutcome === "interrupted") {
                await cancelled.promise;
                return promptResponse("cancelled");
              }
              return promptResponse("end_turn");
            }
            if (params.prompt?.[0]?.text === streamedPrompt) {
              await update(updateText("agent_thought_chunk", "Checking "));
              await update(updateText("agent_thought_chunk", "the fixture"));
              await update(updateText("agent_message_chunk", "Fixture "));
              await update(updateText("agent_message_chunk", "complete"));
              saved = true;
              return promptResponse("end_turn");
            }
            if (params.prompt?.[0]?.text === "No tool") {
              await update(updateText("agent_message_chunk", "ok"));
              saved = true;
              return promptResponse("end_turn");
            }
            if (params.prompt?.[0]?.text === "Wait for cancel") {
              if (options.replayLiveUser) {
                liveReplayText = params.prompt[0].text;
              }
              await update(updateText("agent_message_chunk", "Waiting"));
              await cancelled.promise;
              cancelled = Promise.withResolvers<void>();
              liveReplayText = undefined;
              return promptResponse("cancelled");
            }
            await update(updateText("agent_message_chunk", "Fixture"));
            await update({
              sessionUpdate: "tool_call",
              title: "Read fixture",
              toolCallId: "tool-1",
              status: "in_progress",
            });
            const reply = await peer.call("session/request_permission", {
              sessionId,
              toolCall: { toolCallId: "tool-1", title: "Read fixture" },
              options: [
                {
                  optionId: "one",
                  name: "Use regular scope",
                  kind: "allow_once",
                },
                {
                  optionId: "two",
                  name: "Use narrow scope",
                  kind: "allow_once",
                },
              ],
            });
            replies.push(reply);
            await update({
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-1",
              status: "completed",
            });
            await update(updateText("agent_message_chunk", " end"));
            saved = true;
            return promptResponse("end_turn");
          }
          default:
            throw new AcpError(-32601);
        }
      },
      notification(method) {
        if (method === "session/cancel") cancelled.resolve();
      },
    });
    call.signal.addEventListener("abort", function stop() {
      void peer.close();
    }, { once: true });
    return Promise.resolve({
      handle: String(++started),
      stdin: client.writable,
      stdout: server.readable,
      stderr: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      }),
    });
  }
  return {
    pipe,
    methods,
    replies,
    configCalls,
    publishPromptUpdate,
    finishPrompt,
    pipes() {
      return started;
    },
    setSaved(value: boolean) {
      saved = value;
    },
    setSignedOut(value: boolean) {
      authOut = value;
    },
  };
}

export function fixture(
  peer: ReturnType<typeof fake>,
  storage?: Storage,
  cli?: Pick<Process, "run" | "output">,
  budgets: { requestms?: number; coldms?: number } = { requestms: 2000 },
) {
  const ingress = new TranscriptPublication({
    replayops: 128,
    replaybytes: 64 * 1024,
  });
  const states: string[] = [], events: ContentOp[] = [], upserts: string[] = [];
  const problems: Array<{ code: string; text: string } | undefined> = [];
  const errors: Array<{ code: string; message: string }> = [];
  const diagnostics: unknown[] = [];
  const logs: string[] = [];
  const invalidations: Parameters<HarnessSink["invalidate"]>[0][] = [];
  const retained: ContentOp[] = [];
  const reports: TranscriptReport[] = [];
  const sessionReports: SessionsReport[] = [];
  const rows: Parameters<HarnessSink["indexUpsert"]>[0][] = [];
  let now = 100;
  let native!: AntigravityAdapter;
  let arrival = Promise.withResolvers<void>();
  const sink: HarnessSink = {
    connection(state, problem) {
      states.push(state);
      problems.push(problem);
    },
    error(value) {
      errors.push(value);
    },
    content(_id, op) {
      events.push(op);
      arrival.resolve();
    },
    indexReset() {},
    indexUpsert(meta) {
      upserts.push(meta.id);
      rows.push(meta);
      arrival.resolve();
    },
    indexRemove() {},
    bootstrapComplete() {},
    invalidate(value) {
      invalidations.push(value);
    },
  };
  ingress.bind(sink.content);
  ingress.bindRetention(function retain(_sessionID, input) {
    retained.push(heldOperation(input));
  });
  function unexpectedProcessCall(): Promise<never> {
    return Promise.reject(new Error("Unexpected fake process operation"));
  }
  const process: Process = {
    run: cli?.run ?? unexpectedProcessCall,
    spawn: unexpectedProcessCall,
    adopt: unexpectedProcessCall,
    state: unexpectedProcessCall,
    signal: unexpectedProcessCall,
    output: cli?.output ?? unexpectedProcessCall,
    owned: unexpectedProcessCall,
    env: unexpectedProcessCall,
    pipe: peer.pipe,
    which({ name }) {
      return Promise.resolve({ path: `/guest/bin/${name}` });
    },
  };
  const adapter = hostContractAdapter({
    adapter(report) {
      const checked = wrapTranscriptInvariants(report);
      native = new AntigravityAdapter(
        {
          instanceID: "fake" as InstanceID,
          report: {
            ...checked,
            sessions(input) {
              sessionReports.push(structuredClone(input));
              checked.sessions(input);
            },
            transcript(input) {
              reports.push(structuredClone(input));
              checked.transcript(input);
            },
          },
          log({ text }) {
            logs.push(text);
          },
          ...(storage ? { storage } : {}),
          clock: {
            now() {
              return { now };
            },
          },
        },
        budgets.requestms,
        budgets.coldms,
      );
      return native;
    },
    registration,
    environment: {
      id: "fake",
      epoch: 1,
      facets: { home: { path: home }, process },
    },
    settings: {},
    sink,
    publication: ingress,
    bridgeDeps: {
      now() {
        return 100;
      },
      diagnostic(value) {
        diagnostics.push(value);
      },
      recoveryPolicy: { recoveryconcurrency: 1, recoverypending: 4 },
    },
  });
  async function observe(predicate: (op: ContentOp) => boolean) {
    while (!events.some(predicate)) {
      await arrival.promise;
      arrival = Promise.withResolvers<void>();
    }
  }
  async function waitFor(predicate: () => boolean) {
    while (!predicate()) {
      await arrival.promise;
      arrival = Promise.withResolvers<void>();
    }
  }
  return {
    adapter,
    sink,
    events,
    upserts,
    states,
    problems,
    errors,
    diagnostics,
    logs,
    invalidations,
    retained,
    reports,
    sessionReports,
    rows,
    native,
    setNow(at: number) {
      now = at;
    },
    observe,
    waitFor,
  };
}
