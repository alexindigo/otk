// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Context,
  InstanceID,
  Process,
  RequestsReport,
  SessionID,
  SessionsReport,
  StatusReport,
  TranscriptReport,
} from "@otk/contract";
import { object } from "../acp.ts";
import { AntigravityAdapter } from "../adapter.ts";
import type { Scheduler } from "../deadline.ts";
import { antigravitySessionID as ids } from "../ids.ts";
import { AcpError, AcpPeer } from "../rpc.ts";
import { directory, home, nativeConfig } from "./fixture.ts";
import { wrapTranscriptInvariants } from "./transcript-invariants.ts";

export const scriptedID = ids.encode("scripted");
export const scriptedOther = ids.encode("scripted-other");
export const call = { signal: new AbortController().signal };

export function fakeScheduler() {
  let clock = 0, next = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const scheduler: Scheduler = {
    now: () => clock,
    setTimeout(callback, delay) {
      timers.set(++next, { at: clock + delay, callback });
      return next;
    },
    clearTimeout(id) {
      if (typeof id === "number") timers.delete(id);
    },
  };
  function advance(ms: number) {
    const end = clock + ms;
    for (;;) {
      const first = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!first || first[1].at > end) break;
      const [id, timer] = first;
      clock = Math.max(clock, timer.at);
      timers.delete(id);
      timer.callback();
    }
    clock = end;
  }
  return {
    scheduler,
    advance,
    suspend(ms: number) {
      clock += ms;
      advance(0);
    },
    timers: () => timers.size,
  };
}

type Frame = { method: string; params: unknown; pipe: number };
type Connection = {
  close(): Promise<void>;
  update(id: SessionID, update: unknown): Promise<void>;
  ask(params: unknown): Promise<unknown>;
};

type Script = {
  load?: boolean;
  resume?: boolean;
  request?(frame: Frame, connection: Connection): Promise<unknown>;
  notification?(frame: Frame): void;
};

export function scriptedAgent(script: Script = {}) {
  const frames: Frame[] = [];
  const connections: Connection[] = [];
  const stopped: number[] = [];
  let fresh = 0;
  const pipe: NonNullable<Process["pipe"]> = (_input, { signal }) => {
    const number = connections.length + 1;
    const command = new TransformStream<Uint8Array, Uint8Array>();
    const response = new TransformStream<Uint8Array, Uint8Array>();
    const peer = new AcpPeer(command.readable, response.writable, {
      async request(method, params) {
        const frame = { method, params, pipe: number };
        frames.push(frame);
        const result = await script.request?.(frame, connection);
        if (result !== undefined) return result;
        switch (method) {
          case "initialize":
            return {
              protocolVersion: 1,
              agentCapabilities: {
                loadSession: script.load ?? false,
                sessionCapabilities: {
                  list: {},
                  ...(script.resume !== false && { resume: {} }),
                },
              },
            };
          case "session/list":
            return {
              sessions: [scriptedID, scriptedOther].map((id) => ({
                sessionId: ids.decode(id),
                cwd: directory,
              })),
            };
          case "session/new":
            return {
              sessionId: `scripted-fresh-${++fresh}`,
              configOptions: nativeConfig,
            };
          case "session/load":
          case "session/resume":
          case "session/set_config_option":
            return {
              configOptions: [
                {
                  ...nativeConfig[0],
                  options: [
                    ...nativeConfig[0].options,
                    { value: "alternate", name: "Alternate" },
                  ],
                },
                nativeConfig[1],
              ],
            };
          case "session/prompt":
            await connection.update(
              ids.encode(String(object(params)?.sessionId)),
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Scripted reply" },
              },
            );
            return { stopReason: "end_turn" };
          default:
            throw new AcpError(-32601);
        }
      },
      notification(method, params) {
        const frame = { method, params, pipe: number };
        frames.push(frame);
        script.notification?.(frame);
      },
    });
    const connection: Connection = {
      close: () => peer.close(),
      update(id, update) {
        return peer.notify("session/update", {
          sessionId: ids.decode(id),
          update,
        });
      },
      ask: (params) => peer.call("session/request_permission", params),
    };
    connections.push(connection);
    signal.addEventListener("abort", function terminate() {
      stopped.push(number);
      void connection.close();
    }, { once: true });
    return Promise.resolve({
      handle: String(number),
      stdin: command.writable,
      stdout: response.readable,
      stderr: new ReadableStream({ start: (output) => output.close() }),
    });
  };
  return {
    connections,
    frames,
    pipe,
    stopped,
    pipes: () => connections.length,
    methods: () => frames.map((frame) => frame.method),
  };
}

type Observation =
  | { kind: "status"; value: StatusReport }
  | { kind: "sessions"; value: SessionsReport }
  | { kind: "transcript"; value: TranscriptReport }
  | { kind: "requests"; value: RequestsReport }
  | { kind: "open" | "close" };

export function scriptedHarness(
  agent: ReturnType<typeof scriptedAgent>,
  build = (context: Context) => new AntigravityAdapter(context),
) {
  const observed: Observation[] = [];
  let arrival = Promise.withResolvers<void>();
  let now = 1_000;
  function observe(event: Observation) {
    observed.push(structuredClone(event));
    arrival.resolve();
    arrival = Promise.withResolvers<void>();
  }
  const native = build({
    instanceID: "scripted" as InstanceID,
    clock: { now: () => ({ now: ++now }) },
    log() {},
    report: wrapTranscriptInvariants({
      open() {
        observe({ kind: "open" });
        return { stream: "scripted-stream" };
      },
      close: () => observe({ kind: "close" }),
      status: (value) => observe({ kind: "status", value }),
      sessions: (value) => observe({ kind: "sessions", value }),
      requests: (value) => observe({ kind: "requests", value }),
      transcript: (value) => observe({ kind: "transcript", value }),
      projects() {},
    }),
  });
  function unexpected(): Promise<never> {
    return Promise.reject(new Error("Unexpected scripted process call"));
  }
  const process: Process = {
    run: unexpected,
    output: unexpected,
    spawn: unexpected,
    adopt: unexpected,
    state: unexpected,
    signal: unexpected,
    owned: unexpected,
    env: unexpected,
    which: unexpected,
    pipe: agent.pipe,
  };
  async function waitFor(predicate: (event: Observation) => boolean) {
    while (!observed.some(predicate)) await arrival.promise;
  }
  return {
    native,
    observed,
    waitFor,
    prompt: native.capabilities.prompt!,
    start: () =>
      native.start({
        environment: {
          id: "scripted",
          epoch: 1,
          facets: { process, home: { path: home } },
        },
        settings: {},
      }, call),
  };
}
