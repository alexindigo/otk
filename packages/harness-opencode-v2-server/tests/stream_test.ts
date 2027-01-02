// SPDX-License-Identifier: LGPL-3.0-only
import {
  V2NativeError,
  V2OperationFailure as OperationFailure,
} from "../native-failures.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  ContractFailure,
  ReportPort,
  SessionID,
  StreamID,
} from "@otk/contract";
import type {
  EventDispatchPressure,
  MessagePolicy,
} from "../native-policies.ts";
import { OpencodeV2ServerAdapter, permanentStreamProblem } from "../adapter.ts";
import { assertPendingInventoryReady } from "../pending.ts";
import {
  decodeEvent,
  isPermanentPreAdmissionError,
  sessionEventSequence,
  type StreamPorts,
  V2_SILENCE_MS,
  type V2Event,
  V2Stream,
} from "../stream.ts";

Deno.test("V2 live positions require an exact native sequence in the same session aggregate", function liveOrder() {
  const event = {
    type: "session.step.started",
    data: { sessionID: "ses_target" },
  };
  assertEquals(sessionEventSequence(event, "ses_target"), undefined);
  assertEquals(
    sessionEventSequence({
      ...event,
      durable: { aggregateID: "ses_target", seq: 0 },
    }, "ses_target"),
    0,
  );
  assertEquals(
    sessionEventSequence({
      ...event,
      durable: { aggregateID: "ses_other", seq: 41 },
    }, "ses_target"),
    undefined,
  );
  assertEquals(
    sessionEventSequence({
      ...event,
      durable: { aggregateID: "ses_target", seq: 1.5 },
    }, "ses_target"),
    undefined,
  );
});

function setup(
  overrides: Partial<StreamPorts> = {},
  budgets: { replayops?: number; replaybytes?: number } = {},
) {
  const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const applied: V2Event[] = [],
    order: string[] = [],
    diagnostics: unknown[] = [];
  const encoder = new TextEncoder();
  const stream = new V2Stream(
    {
      discover: () =>
        Promise.resolve({
          endpoint: { url: "http://127.0.0.1:42" },
          version: "2.2.6",
          pid: 42,
        }),
      resync: () => {
        order.push("snapshot");
        return Promise.resolve(() => {
          order.push("commit");
        });
      },
      event: (event) => {
        applied.push(event);
      },
      connected: () => {
        order.push("ready");
      },
      disconnected: () => {},
      diagnostic: (error) => {
        diagnostics.push(error);
      },
      ...overrides,
    },
    {
      requestms: 1000,
      reconnectmax: 1,
      heartbeattimeout: 45,
      replayops: 2,
      replaybytes: 1024,
      ...budgets,
    },
    (_input, options) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controllers.push(controller);
              order.push("subscribed");
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"server.connected","data":{}}\r\n\r\n',
                ),
              );
              options?.signal?.addEventListener("abort", () => {
                try {
                  controller.error(options.signal?.reason);
                } catch { /* already retired */ }
              }, { once: true });
            },
          }, { highWaterMark: 0 }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      ),
  );
  const send = (event: unknown, index = controllers.length - 1) =>
    controllers[index].enqueue(
      encoder.encode(`data: ${JSON.stringify(event)}\n\n`),
    );
  return { stream, controllers, applied, order, send, diagnostics };
}
async function until(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error("Stream contract timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
Deno.test("V2 dispatch diagnostics expose native lag, queue progress and handler cost", async () => {
  const samples: EventDispatchPressure[] = [];
  const x = setup({ dispatch: (pressure) => samples.push(pressure) });
  try {
    await x.stream.start();
    x.send({
      type: "session.synthetic",
      created: Date.now() - 2000,
      data: { sessionID: "ses_diagnostics", text: "record" },
    });
    await until(() =>
      x.applied.length === 1 && x.stream.pressure?.handled === 1
    );
    assertEquals(x.stream.pressure?.nativeLagMs! >= 2000, true);
    assertEquals(x.stream.pressure?.maxNativeLagMs! >= 2000, true);
    assertEquals(x.stream.pressure?.queued, 0);
  } finally {
    await x.stream.stop();
  }
  assertEquals(samples.at(-1)?.received, 1);
  assertEquals(samples.at(-1)?.handled, 1);
  assertEquals(samples.at(-1)?.handlerMs! >= 0, true);
});
Deno.test("V2 bounded dispatch exposes its queue and owns one next transport chunk while preserving order", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const delivered: number[] = [];
  const x = setup({
    event: async (event) => {
      delivered.push(Number(event.data.order));
      if (event.data.order === 0) {
        entered.resolve();
        await release.promise;
      }
    },
  });
  try {
    await x.stream.start();
    x.send({
      type: "session.execution.started",
      data: { sessionID: "ses_1", order: 0 },
    });
    await entered.promise;
    for (let i = 1; i <= 20; i++) {
      x.send({
        id: String(i),
        type: "session.execution.started",
        data: { sessionID: "ses_1", order: i },
      });
    }
    await until(() => x.stream.pressure?.backpressured === true);
    assertEquals(delivered, [0], "Parser dispatch remains serial");
    assertEquals(
      x.stream.pressure?.queued,
      3,
      "Two budgeted events and one parser frame await dispatch",
    );
    assertEquals(x.stream.pressure?.activeType, "session.execution.started");
    assertEquals(
      x.controllers[0].desiredSize,
      -16,
      "Only the bounded queue, parser frame and one next chunk can leave the transport",
    );
    release.resolve();
    await until(() => delivered.length === 21);
    assertEquals(delivered, Array.from({ length: 21 }, (_, i) => i));
  } finally {
    release.resolve();
    await x.stream.stop();
  }
});

Deno.test("V2 bootstrap byte admission remains backpressured with transport read-ahead", async () => {
  const entered = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const x = setup({
    resync: async () => {
      entered.resolve();
      await release.promise;
      return () => {};
    },
  }, { replayops: 100, replaybytes: 64 });
  const starting = x.stream.start();
  try {
    await entered.promise;
    assertEquals(x.stream.readClient.service.version, "2.2.6");
    assertThrows(() => x.stream.client, OperationFailure);
    for (let i = 0; i < 3; i++) {
      x.send({
        id: String(i),
        type: "session.execution.started",
        data: { sessionID: "ses_1", order: i, payload: "x".repeat(100) },
      });
    }
    for (let i = 0; i < 5; i++) await Promise.resolve();
    assertEquals(x.applied, []);
    assertEquals(x.order.includes("ready"), false);
    release.resolve();
    await starting;
    assertEquals(x.stream.readClient, x.stream.client);
    await until(() => x.applied.length === 3);
    assertEquals(x.applied.map((event) => event.data.order), [0, 1, 2]);
  } finally {
    release.resolve();
    await x.stream.stop();
  }
});
Deno.test("V2 stream subscribes before snapshot and replays bounded bootstrap in order", async () => {
  const gate = Promise.withResolvers<void>();
  let snapshots = 0;
  const x = setup({
    resync: async () => {
      snapshots++;
      await gate.promise;
      return () => {};
    },
  });
  const starting = x.stream.start();
  await until(() => snapshots === 1);
  x.send({ type: "server.connected", data: {} });
  for (let i = 0; i < 5; i++) {
    x.send({
      id: String(i),
      type: "session.execution.started",
      data: { sessionID: "ses_1", order: i },
    });
  }
  await new Promise((r) => setTimeout(r, 10));
  assertEquals(x.applied.length, 0);
  gate.resolve();
  await starting;
  await until(() => x.applied.length === 5);
  assertEquals(snapshots, 1);
  assertEquals(x.applied.map((e) => e.data.order), [0, 1, 2, 3, 4]);
  x.send({
    id: "4",
    type: "session.execution.started",
    data: { sessionID: "ses_1", order: 4 },
  });
  await x.stream.stop();
  assertEquals(x.applied.length, 5);
});
Deno.test("V2 stream reconnect re-discovers, resyncs and fences old generations", async () => {
  let generation = 0;
  const x = setup({
    discover: () => {
      generation++;
      return Promise.resolve({
        endpoint: { url: "http://127.0.0.1:42" },
        pid: generation,
        version: "2.2.6",
      });
    },
  });
  await x.stream.start();
  assertEquals(x.order, ["subscribed", "snapshot", "commit", "ready"]);
  x.controllers[0].error(new Error("deliberate disconnect"));
  await until(() => x.order.filter((e) => e === "ready").length === 2);
  assertEquals(generation, 2);
  assertEquals(x.order, [
    "subscribed",
    "snapshot",
    "commit",
    "ready",
    "subscribed",
    "snapshot",
    "commit",
    "ready",
  ]);
  await x.stream.stop();
});

Deno.test("V2 mid-body reset is caught by the stream loop and reconnects", async () => {
  const disconnected: number[] = [];
  const x = setup({
    disconnected: (generation) => disconnected.push(generation),
  });
  try {
    await x.stream.start();
    const client = x.stream.client;
    const reset = new TypeError("error reading a body from connection");
    x.controllers[0].enqueue(new TextEncoder().encode('data: {"type":'));
    x.controllers[0].error(reset);
    await until(() => disconnected.length === 1);
    assertEquals(client.signal.aborted, true);
    assertEquals(x.diagnostics, [reset]);
    await until(() =>
      x.order.filter((event) => event === "ready").length === 2
    );
    x.send({ type: "session.execution.started", data: { sessionID: "ses_1" } });
    await until(() => x.applied.length === 1);
    assertEquals(disconnected, [1]);
  } finally {
    await x.stream.stop();
  }
});

Deno.test("V2 projection exceptions reconnect and resync instead of dropping native facts", async () => {
  const failure = new Error("unknown native shape");
  let broken = true;
  const x = setup({
    event: () => {
      if (broken) throw failure;
    },
  });
  try {
    await x.stream.start();
    const previous = x.stream.client;
    x.send({
      type: "session.message.content.updated",
      data: { sessionID: "ses_1", messageID: "msg_1" },
    });
    await until(() => x.order.filter((e) => e === "ready").length === 2);
    assertEquals(previous.signal.aborted, true);
    assertEquals(x.diagnostics, [failure]);
    assertEquals(x.order.filter((e) => e === "snapshot").length, 2);
    broken = false;
  } finally {
    await x.stream.stop();
  }
});

Deno.test("V2 body-read failure retires concurrent reads as unavailable, not a raw transport throw", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const x = setup();
  try {
    await x.stream.start();
    const reading = x.stream.client.read(
      async () => {
        entered.resolve();
        await release.promise;
        return "late native result";
      },
      undefined,
      "interactive",
    );
    const rejected = assertRejects(() => reading, OperationFailure);
    await entered.promise;
    x.controllers[0].enqueue(new TextEncoder().encode('data: {"type":'));
    x.controllers[0].error(
      new TypeError("error reading a body from connection"),
    );
    await until(() => x.diagnostics.length === 1);
    release.resolve();
    const error = await rejected;
    assertEquals(error.outcome, "unavailable");
    assertEquals(error.code, "native.unavailable");
  } finally {
    release.resolve();
    await x.stream.stop();
  }
});
Deno.test("V2 stream stop joins bootstrap and drops its late commit", async () => {
  let commit = false, entered = false;
  const x = setup({
    resync: async (_client, signal) => {
      entered = true;
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true })
      );
      return () => {
        commit = true;
      };
    },
  });
  const start = x.stream.start();
  const rejected = assertRejects(() => start);
  await until(() => entered);
  await x.stream.stop();
  await rejected;
  assertEquals(commit, false);
});
Deno.test("V2 stream awaits reconnect backfill before buffered events and readiness", async () => {
  const gate = Promise.withResolvers<void>();
  let entered = false;
  const x = setup({
    resync: () =>
      Promise.resolve(async () => {
        entered = true;
        await gate.promise;
      }),
  });
  const starting = x.stream.start();
  try {
    await until(() => entered);
    x.send({
      id: "backfill-race",
      type: "session.execution.succeeded",
      data: { sessionID: "ses_1" },
    });
    await new Promise((r) => setTimeout(r, 10));
    assertEquals(x.applied.length, 0);
    assertEquals(x.order.includes("ready"), false);
    gate.resolve();
    await starting;
    await until(() => x.applied.length === 1);
    assertEquals(x.order.at(-1), "ready");
  } finally {
    gate.resolve();
    await x.stream.stop();
  }
});
Deno.test("V2 execution salvage keeps valid run facts from drifted frames", () => {
  assertEquals(
    decodeEvent({
      id: 99,
      type: "session.execution.failed",
      data: { sessionID: "ses_1" },
      location: "drift",
    }),
    { type: "session.execution.failed", data: { sessionID: "ses_1" } },
  );
  assertEquals(
    decodeEvent({
      id: 99,
      type: "session.text.delta",
      data: { sessionID: "ses_1" },
    }),
    undefined,
  );
  assertEquals(V2_SILENCE_MS, 45_000);
});

Deno.test("V2 subscribed consumer delivers salvaged execution frames without reconnecting", async () => {
  const x = setup();
  try {
    await x.stream.start();
    x.send({
      id: 99,
      type: "session.execution.failed",
      data: { sessionID: "ses_1" },
      location: "schema drift",
    });
    await until(() => x.applied.length === 1);
    assertEquals(x.applied, [{
      type: "session.execution.failed",
      data: { sessionID: "ses_1" },
    }]);
    assertEquals(x.controllers.length, 1);
  } finally {
    await x.stream.stop();
  }
});

Deno.test("V2 byte watchdog uses 45 seconds, observes comments and reconnects on silence", async () => {
  const original = globalThis.setTimeout;
  const thresholds: number[] = [];
  // Test-owned clock compression, not a product timeout/test hook.
  globalThis.setTimeout =
    ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms === V2_SILENCE_MS) thresholds.push(ms);
      return original(
        handler,
        ms === V2_SILENCE_MS ? 80 : ms === 1000 ? 1 : ms,
        ...args,
      );
    }) as typeof setTimeout;
  const x = setup();
  try {
    await x.stream.start();
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => original(resolve, 30));
      x.controllers[0].enqueue(new TextEncoder().encode(": heartbeat\n\n"));
    }
    assertEquals(x.controllers.length, 1);
    await until(() => x.controllers.length === 2);
    assertEquals(thresholds.length >= 4, true);
    assertEquals(
      x.diagnostics.some((error) => String(error).includes("silent")),
      true,
    );
  } finally {
    await x.stream.stop();
    globalThis.setTimeout = original;
  }
});

Deno.test("isPermanentPreAdmissionError, permanentStreamProblem, and assertPendingInventoryReady classify boundaries", () => {
  for (
    const code of [
      "authentication",
      "version",
      "config",
      "unsupported",
      "params",
    ]
  ) {
    assertEquals(
      isPermanentPreAdmissionError(new V2NativeError(code, "permanent")),
      true,
    );
    assertEquals(
      isPermanentPreAdmissionError(
        new OperationFailure("rejected", code, undefined, {
          reason: "permanent",
        }),
      ),
      true,
    );
    assertEquals(
      isPermanentPreAdmissionError(
        new Error("wrapped", { cause: new V2NativeError(code, "permanent") }),
      ),
      true,
    );
  }
  assertEquals(
    isPermanentPreAdmissionError(new V2NativeError("no-server", "offline")),
    false,
  );
  assertEquals(
    isPermanentPreAdmissionError(new V2NativeError("discovery", "stale")),
    false,
  );
  assertEquals(
    isPermanentPreAdmissionError(
      new OperationFailure("unavailable", "authentication", undefined),
    ),
    false,
  );
  assertEquals(
    isPermanentPreAdmissionError(new TypeError("network reset")),
    false,
  );

  const authProblem = permanentStreamProblem(
    new V2NativeError(
      "authentication",
      "Opencode authentication failed (401).",
    ),
  );
  assertEquals(authProblem, {
    outcome: "unavailable",
    code: "authentication",
    text: "Opencode authentication failed (401).",
  });
  const opProblem = permanentStreamProblem(
    new OperationFailure(
      "rejected",
      "config",
      undefined,
      { reason: "Bad config." },
      "diag-1",
    ),
  );
  assertEquals(opProblem, {
    outcome: "rejected",
    code: "config",
    text: "Bad config.",
    diagnosticID: "diag-1",
  });
  const redacted = permanentStreamProblem(
    new Error("authorization: Bearer secret-token"),
  );
  assertEquals(redacted.outcome, "unavailable");
  assertEquals(redacted.code, "native.unavailable");
  assertEquals(redacted.text.includes("secret-token"), false);
  assertEquals(permanentStreamProblem("non-error"), {
    outcome: "unavailable",
    code: "native.unavailable",
    text: "The OpenCode V2 service is unavailable.",
  });

  assertPendingInventoryReady(true);
  const notReady = assertThrows(
    () => assertPendingInventoryReady(false),
    OperationFailure,
  );
  assertEquals(notReady.outcome, "unavailable");
  assertEquals(notReady.code, "native.unavailable");
});

Deno.test("V2Stream.connected stays false through resync and buffered replay until connected fires", async () => {
  const resyncEntered = Promise.withResolvers<void>();
  const resyncRelease = Promise.withResolvers<void>();
  const replayEntered = Promise.withResolvers<void>();
  const replayRelease = Promise.withResolvers<void>();
  let connectedDuringResync = true;
  let connectedDuringReplay = true;
  let connectedAtCallback = false;
  let connectedAfterDisconnect = true;
  const x = setup({
    resync: async () => {
      connectedDuringResync = x.stream.connected;
      resyncEntered.resolve();
      await resyncRelease.promise;
      return () => {};
    },
    event: async (_event, _client, _signal, _gen, replay) => {
      if (replay) {
        connectedDuringReplay = x.stream.connected;
        replayEntered.resolve();
        await replayRelease.promise;
      }
    },
    connected: () => {
      connectedAtCallback = x.stream.connected;
    },
    disconnected: () => {
      connectedAfterDisconnect = x.stream.connected;
    },
  });
  assertEquals(x.stream.connected, false);
  const starting = x.stream.start();
  try {
    await resyncEntered.promise;
    assertEquals(connectedDuringResync, false);
    assertEquals(x.stream.connected, false);
    x.send({
      id: "queued-1",
      type: "session.execution.started",
      data: { sessionID: "ses_1" },
    });
    await until(() => x.stream.pressure?.queued === 1);
    resyncRelease.resolve();
    await replayEntered.promise;
    assertEquals(connectedDuringReplay, false);
    assertEquals(x.stream.connected, false);
    replayRelease.resolve();
    await starting;
    assertEquals(connectedAtCallback, true);
    assertEquals(x.stream.connected, true);
  } finally {
    resyncRelease.resolve();
    replayRelease.resolve();
    await x.stream.stop();
  }
  assertEquals(connectedAfterDisconnect, false);
  assertEquals(x.stream.connected, false);
});

Deno.test("V2Stream retries transient pre-admission discovery failures with bounded exponential backoff", async () => {
  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout =
    ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      if (ms !== undefined && ms !== V2_SILENCE_MS) delays.push(ms);
      return original(
        handler,
        ms !== undefined && ms >= 1000 && ms !== V2_SILENCE_MS ? 1 : ms,
        ...args,
      );
    }) as typeof setTimeout;
  let attempts = 0;
  const disconnected: number[] = [];
  const diagnostics: unknown[] = [];
  const encoder = new TextEncoder();
  const stream = new V2Stream(
    {
      discover: () => {
        attempts++;
        if (attempts === 1) {
          return Promise.reject(
            new V2NativeError("no-server", "No opencode service is running"),
          );
        }
        if (attempts === 2) {
          return Promise.reject(
            new V2NativeError("discovery", "changed during discovery"),
          );
        }
        if (attempts === 3) {
          return Promise.reject(
            new V2NativeError("no-server", "temporarily unavailable (503)"),
          );
        }
        return Promise.resolve({
          endpoint: { url: "http://127.0.0.1:42" },
          version: "2.2.6",
          pid: 42,
        });
      },
      resync: () => Promise.resolve(() => {}),
      event: () => {},
      connected: () => {},
      disconnected: (gen) => disconnected.push(gen),
      diagnostic: (error) => diagnostics.push(error),
    },
    {
      requestms: 1000,
      reconnectmax: 2,
      heartbeattimeout: 45,
      replayops: 2,
      replaybytes: 1024,
    },
    (_input, options) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              options?.signal?.addEventListener("abort", () => {
                try {
                  controller.error(options.signal?.reason);
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
      ),
  );
  try {
    await stream.start();
    assertEquals(attempts, 4);
    assertEquals(delays, [1000, 2000, 2000]);
    assertEquals(disconnected, [1, 2, 3]);
    assertEquals(diagnostics.length, 3);
    assertEquals(stream.connected, true);
  } finally {
    await stream.stop();
    globalThis.setTimeout = original;
  }
});

Deno.test("V2Stream retries transient pre-admission SSE, EOF, mid-bootstrap reset, mid-resync drop, and silence failures", async () => {
  const original = globalThis.setTimeout;
  globalThis.setTimeout =
    ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      return original(
        handler,
        ms === V2_SILENCE_MS ? 15 : ms !== undefined && ms >= 1000 ? 1 : ms,
        ...args,
      );
    }) as typeof setTimeout;
  const encoder = new TextEncoder();
  const scenarios = [
    "sse-503",
    "eof-before-connected",
    "mid-bootstrap-reset",
    "mid-resync-drop",
    "pre-admission-silence",
  ] as const;
  try {
    for (const scenario of scenarios) {
      let attempt = 0;
      const connectedGens: number[] = [];
      const stream = new V2Stream(
        {
          discover: () =>
            Promise.resolve({
              endpoint: { url: "http://127.0.0.1:42" },
              version: "2.2.6",
              pid: 42,
            }),
          resync: (_client, signal, generation) => {
            if (scenario === "mid-resync-drop" && generation === 1) {
              return Promise.reject(new TypeError("mid-resync drop"));
            }
            if (scenario === "mid-bootstrap-reset" && generation === 1) {
              return new Promise((_resolve, reject) => {
                signal.addEventListener(
                  "abort",
                  () => reject(signal.reason),
                  { once: true },
                );
              });
            }
            return Promise.resolve(() => {});
          },
          event: () => {},
          connected: (_client, generation) => connectedGens.push(generation),
          disconnected: () => {},
          diagnostic: () => {},
        },
        {
          requestms: 1000,
          reconnectmax: 1,
          heartbeattimeout: 45,
          replayops: 2,
          replaybytes: 1024,
        },
        (_input, options) => {
          attempt++;
          if (attempt === 1 && scenario === "sse-503") {
            return Promise.resolve(new Response("busy", { status: 503 }));
          }
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  if (attempt === 1 && scenario === "eof-before-connected") {
                    controller.close();
                    return;
                  }
                  if (attempt === 1 && scenario === "pre-admission-silence") {
                    options?.signal?.addEventListener("abort", () => {
                      try {
                        controller.error(options.signal?.reason);
                      } catch { /* closed */ }
                    }, { once: true });
                    return;
                  }
                  controller.enqueue(
                    encoder.encode(
                      'data: {"type":"server.connected","data":{}}\n\n',
                    ),
                  );
                  if (attempt === 1 && scenario === "mid-bootstrap-reset") {
                    queueMicrotask(() => {
                      try {
                        controller.error(
                          new TypeError("error reading a body from connection"),
                        );
                      } catch { /* closed */ }
                    });
                  }
                  options?.signal?.addEventListener("abort", () => {
                    try {
                      controller.error(options.signal?.reason);
                    } catch { /* closed */ }
                  }, { once: true });
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            ),
          );
        },
      );
      try {
        await stream.start();
        assertEquals(attempt, 2, `scenario ${scenario} admits generation 2`);
        assertEquals(connectedGens, [2]);
      } finally {
        await stream.stop();
      }
    }
  } finally {
    globalThis.setTimeout = original;
  }
});

Deno.test("V2Stream.stop() during pre-admission backoff wakes immediately and rejects start()", async () => {
  const backoffEntered = Promise.withResolvers<void>();
  let calls = 0;
  const stream = new V2Stream(
    {
      discover: () => {
        calls++;
        backoffEntered.resolve();
        return Promise.reject(
          new V2NativeError("no-server", "offline during startup"),
        );
      },
      resync: () => Promise.resolve(() => {}),
      event: () => {},
      connected: () => {},
      disconnected: () => {},
      diagnostic: () => {},
    },
    {
      requestms: 1000,
      reconnectmax: 60,
      heartbeattimeout: 45,
      replayops: 2,
      replaybytes: 1024,
    },
  );
  const starting = stream.start();
  const rejected = assertRejects(() => starting);
  await backoffEntered.promise;
  await new Promise((resolve) => setTimeout(resolve, 10));
  await stream.stop();
  await rejected;
  assertEquals(calls, 1);
});

Deno.test("V2Stream rejects permanent pre-admission errors on attempt 1 without retrying", async () => {
  const encoder = new TextEncoder();
  const cases: Array<{
    name: string;
    code: string;
    discover?: () => Promise<never>;
    endpointUrl?: string;
    sseStatus?: number;
    resyncError?: Error;
  }> = [
    {
      name: "discover-auth",
      code: "authentication",
      discover: () =>
        Promise.reject(new V2NativeError("authentication", "bad auth (401)")),
    },
    {
      name: "discover-version",
      code: "version",
      discover: () =>
        Promise.reject(new V2NativeError("version", "incompatible version")),
    },
    {
      name: "discover-config",
      code: "config",
      discover: () =>
        Promise.reject(new V2NativeError("config", "HOME is unset")),
    },
    { name: "sse-401", code: "authentication", sseStatus: 401 },
    { name: "sse-403", code: "authentication", sseStatus: 403 },
    { name: "sse-404", code: "version", sseStatus: 404 },
    { name: "invalid-url", code: "config", endpointUrl: "not-a-valid-url" },
    {
      name: "resync-401",
      code: "authentication",
      resyncError: new V2NativeError(
        "authentication",
        "Opencode authentication failed (401).",
      ),
    },
    {
      name: "resync-403",
      code: "authentication",
      resyncError: new V2NativeError(
        "authentication",
        "Opencode authentication forbidden (403).",
      ),
    },
  ];
  for (const item of cases) {
    let calls = 0;
    const failedCalls: unknown[] = [];
    const disconnectedCalls: number[] = [];
    const stream = new V2Stream(
      {
        discover: () => {
          calls++;
          if (item.discover) return item.discover();
          return Promise.resolve({
            endpoint: { url: item.endpointUrl ?? "http://127.0.0.1:42" },
            version: "2.2.6",
            pid: 42,
          });
        },
        resync: () => {
          if (item.resyncError) return Promise.reject(item.resyncError);
          return Promise.resolve(() => {});
        },
        event: () => {},
        connected: () => {},
        disconnected: (gen) => disconnectedCalls.push(gen),
        failed: (error) => failedCalls.push(error),
        diagnostic: () => {},
      },
      {
        requestms: 1000,
        reconnectmax: 1,
        heartbeattimeout: 45,
        replayops: 2,
        replaybytes: 1024,
      },
      (_input, options) => {
        if (item.sseStatus !== undefined) {
          return Promise.resolve(
            new Response("rejected", { status: item.sseStatus }),
          );
        }
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  encoder.encode(
                    'data: {"type":"server.connected","data":{}}\n\n',
                  ),
                );
                options?.signal?.addEventListener("abort", () => {
                  try {
                    controller.error(options.signal?.reason);
                  } catch { /* closed */ }
                }, { once: true });
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        );
      },
    );
    try {
      const error = await assertRejects(() => stream.start(), V2NativeError);
      assertEquals(error.code, item.code, item.name);
      assertEquals(calls, 1, `${item.name} must not retry`);
      assertEquals(failedCalls.length, 1, `${item.name} calls ports.failed`);
      assertEquals(disconnectedCalls, [], `${item.name} skips disconnected`);
    } finally {
      await stream.stop();
    }
  }
});

async function assertContractUnavailable(
  run: () => Promise<unknown>,
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  assertEquals(caught !== undefined, true, "expected rejection");
  const failure = caught as ContractFailure;
  assertEquals(failure.outcome, "unavailable");
  assertEquals(failure.code, "native.unavailable");
}

const testMessagePolicy: MessagePolicy = {
  bridgepages: 4,
  prefetchms: 250,
  prefetchbytes: 1_048_576,
  coolms: 5_000,
  preloadms: 500,
  concurrency: 4,
  replayops: 16,
  replaybytes: 65_536,
  recoveryconcurrency: 2,
  recoverypending: 16,
  retryms: 250,
};

function recordingReportPort(): {
  port: ReportPort;
  statuses: Array<{
    state?: string;
    problem?: ContractFailure | null;
  }>;
} {
  let streamSeq = 0;
  const statuses: Array<{
    state?: string;
    problem?: ContractFailure | null;
  }> = [];
  const port: ReportPort = {
    open() {
      return { stream: `stream-${++streamSeq}` as StreamID };
    },
    close() {},
    status(input) {
      statuses.push({
        state: input.state,
        ...("problem" in input ? { problem: input.problem } : {}),
      });
    },
    sessions() {},
    transcript() {},
    requests() {},
    projects() {},
  };
  return { port, statuses };
}

Deno.test("OpencodeV2ServerAdapter supervised startup resolves immediately, gates pending lists through replay, and recovers on generation 2", async () => {
  const original = globalThis.setTimeout;
  globalThis.setTimeout =
    ((handler: TimerHandler, ms?: number, ...args: unknown[]) => {
      return original(
        handler,
        ms !== undefined && ms >= 1000 && ms !== V2_SILENCE_MS ? 1 : ms,
        ...args,
      );
    }) as typeof setTimeout;
  const root = await Deno.makeTempDir();
  const serviceFile = `${root}/service.json`;
  const encoder = new TextEncoder();
  const gateGen2Resync = Promise.withResolvers<void>();
  const enteredGen2Resync = Promise.withResolvers<void>();
  let eventAttempts = 0;
  let activeControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (url.pathname === "/api/session/active") {
        if (eventAttempts === 1) {
          const ctrl = activeControllers[0];
          queueMicrotask(() => {
            try {
              ctrl?.error(
                new TypeError("error reading a body from connection"),
              );
            } catch { /* closed */ }
          });
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            })
          );
          return Response.json({ data: {} });
        }
        if (eventAttempts === 2) {
          enteredGen2Resync.resolve();
          await gateGen2Resync.promise;
        }
        return Response.json({ data: {} });
      }
      if (url.pathname === "/api/debug/location") {
        return Response.json([]);
      }
      if (url.pathname === "/api/event") {
        eventAttempts++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              activeControllers.push(controller);
              controller.enqueue(
                encoder.encode(
                  'data: {"type":"server.connected","data":{}}\n\n',
                ),
              );
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  );
  const { port, statuses } = recordingReportPort();
  const adapter = new OpencodeV2ServerAdapter({
    serviceFile,
    superviseStartup: true,
    harness: { requestms: 5000, reconnectmax: 1, heartbeattimeout: 45 },
    messages: testMessagePolicy,
    report: port,
  });
  const sid = "opcv2-ses_1" as SessionID;
  const call = { signal: new AbortController().signal };
  try {
    // Registration does not exist yet: supervised start must resolve immediately.
    await adapter.start(
      { environment: { id: "env-1", epoch: 1, facets: {} }, settings: {} },
      call,
    );
    assertEquals(adapter.stream.connected, false);
    assertEquals(statuses[0]?.state, "connecting");

    // Pre-admission pending lists must reject as native.unavailable, never [].
    await assertContractUnavailable(() =>
      adapter.pending.contract.permissions.list({ id: sid }, call)
    );
    await assertContractUnavailable(() =>
      adapter.pending.contract.questions.list({ id: sid }, call)
    );
    await assertContractUnavailable(() =>
      adapter.pending.contract.forms.list({ id: sid }, call)
    );

    // Publish registration so generation 1 drops mid-bootstrap and generation 2 enters resync.
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid: 42,
      }),
    );
    await enteredGen2Resync.promise;
    // Queue a live event while resync is held so mid-replay window stays un-admitted.
    activeControllers.at(-1)?.enqueue(
      encoder.encode(
        'data: {"id":"evt-1","type":"session.execution.started","data":{"sessionID":"ses_1"}}\n\n',
      ),
    );
    await until(() => adapter.stream.pressure?.queued === 1);
    assertEquals(adapter.stream.connected, false);
    await assertContractUnavailable(() =>
      adapter.pending.contract.permissions.list({ id: sid }, call)
    );
    await assertContractUnavailable(() =>
      adapter.pending.contract.questions.list({ id: sid }, call)
    );
    await assertContractUnavailable(() =>
      adapter.pending.contract.forms.list({ id: sid }, call)
    );

    // Release generation 2 resync -> connected with problem: null.
    gateGen2Resync.resolve();
    await until(() => adapter.stream.connected);
    const states = statuses.map((s) => s.state);
    assertEquals(states[0], "connecting");
    assertEquals(states.includes("reconnecting"), true);
    assertEquals(states.at(-1), "connected");
    assertEquals(statuses.at(-1)?.problem, null);

    // Post-admission pending lists succeed normally.
    assertEquals(
      await adapter.pending.contract.permissions.list({ id: sid }, call),
      { items: [] },
    );
    assertEquals(
      await adapter.pending.contract.questions.list({ id: sid }, call),
      { items: [] },
    );
    assertEquals(
      await adapter.pending.contract.forms.list({ id: sid }, call),
      { items: [] },
    );
  } finally {
    gateGen2Resync.resolve();
    await adapter.stop({}, call);
    for (const c of activeControllers) {
      try {
        c.close();
      } catch { /* closed */ }
    }
    activeControllers = [];
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
    globalThis.setTimeout = original;
  }
});

Deno.test("OpencodeV2ServerAdapter recovery clears old problems but preserves current resync inventory problems", async function resyncProblemOwnership() {
  const root = await Deno.makeTempDir();
  const serviceFile = `${root}/service.json`;
  const location = { directory: "/repo" };
  let mode: "denied" | "healthy" | "permission" | "form" = "denied";
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/api/info") {
        return Response.json({ version: "2.2.6", pid: 42 });
      }
      if (path === "/api/session/active") return Response.json({ data: {} });
      if (path === "/api/debug/location") return Response.json([location]);
      if (
        path === "/api/shell" || path === "/api/permission/request" ||
        path === "/api/form"
      ) {
        if (
          (mode === "permission" && path === "/api/permission/request") ||
          (mode === "form" && path === "/api/form")
        ) return new Response("inventory unavailable", { status: 503 });
        return Response.json({ location, data: [] });
      }
      if (path === "/api/event") {
        if (mode === "denied") return new Response("denied", { status: 401 });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(
                'data: {"type":"server.connected","data":{}}\n\n',
              ));
              request.signal.addEventListener("abort", () => {
                try {
                  controller.close();
                } catch { /* already closed */ }
              }, { once: true });
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  );
  const { port, statuses } = recordingReportPort();
  const adapter = new OpencodeV2ServerAdapter({
    serviceFile,
    superviseStartup: true,
    harness: { requestms: 5000, reconnectmax: 1, heartbeattimeout: 45 },
    messages: testMessagePolicy,
    report: port,
  });
  const call = { signal: new AbortController().signal };
  try {
    await Deno.writeTextFile(
      serviceFile,
      JSON.stringify({
        url: `http://127.0.0.1:${server.addr.port}`,
        version: "2.2.6",
        pid: 42,
      }),
    );
    await adapter.start(
      { environment: { id: "env-1", epoch: 1, facets: {} }, settings: {} },
      call,
    );
    await until(() => statuses.some((entry) => entry.state === "unavailable"));
    assertEquals(statuses.at(-1)?.problem?.code, "authentication");
    for (const next of ["healthy", "permission", "form", "healthy"] as const) {
      await adapter.stream.stop();
      mode = next;
      const before = statuses.length;
      await adapter.stream.start();
      const reports = statuses.slice(before);
      assertEquals(reports.at(-1)?.state, "connected");
      if (next === "healthy") {
        assertEquals(reports.at(-1)?.problem, null);
      } else {
        assertEquals(
          reports.find((entry) => entry.problem)?.problem?.code,
          `inventory.${next}`,
        );
        assertEquals(reports.at(-1)?.problem, undefined);
        assertEquals(reports.some((entry) => entry.problem === null), false);
      }
    }
  } finally {
    await adapter.stop({}, call);
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("OpencodeV2ServerAdapter supervised permanent 401/403/404 stops retrying, reports unavailable, and keeps pending lists unavailable", async () => {
  for (const status of [401, 403, 404] as const) {
    const root = await Deno.makeTempDir();
    const serviceFile = `${root}/service.json`;
    let eventCalls = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/api/info") {
          return Response.json({ version: "2.2.6", pid: 42 });
        }
        if (url.pathname === "/api/event") {
          eventCalls++;
          return new Response("denied", { status });
        }
        return new Response("not found", { status: 404 });
      },
    );
    const diagnostics: unknown[] = [];
    const { port, statuses } = recordingReportPort();
    const adapter = new OpencodeV2ServerAdapter(
      {
        serviceFile,
        superviseStartup: true,
        harness: { requestms: 5000, reconnectmax: 1, heartbeattimeout: 45 },
        messages: testMessagePolicy,
        report: port,
      },
      undefined,
      (error) => diagnostics.push(error),
    );
    const sid = "opcv2-ses_1" as SessionID;
    const call = { signal: new AbortController().signal };
    try {
      await Deno.writeTextFile(
        serviceFile,
        JSON.stringify({
          url: `http://127.0.0.1:${server.addr.port}`,
          version: "2.2.6",
          pid: 42,
        }),
      );
      await adapter.start(
        { environment: { id: "env-1", epoch: 1, facets: {} }, settings: {} },
        call,
      );
      await until(() =>
        statuses.some((entry) => entry.state === "unavailable")
      );
      assertEquals(eventCalls, 1, `HTTP ${status} must stop after attempt 1`);
      assertEquals(
        statuses.some((entry) => entry.state === "reconnecting"),
        false,
        `HTTP ${status} must not emit reconnecting`,
      );
      const unavailable = statuses.find((entry) =>
        entry.state === "unavailable"
      );
      assertEquals(
        unavailable?.problem?.code,
        status === 404 ? "version" : "authentication",
      );
      assertEquals(diagnostics.length >= 1, true);
      await assertContractUnavailable(() =>
        adapter.pending.contract.permissions.list({ id: sid }, call)
      );
      await assertContractUnavailable(() =>
        adapter.pending.contract.questions.list({ id: sid }, call)
      );
      await assertContractUnavailable(() =>
        adapter.pending.contract.forms.list({ id: sid }, call)
      );
    } finally {
      await adapter.stop({}, call);
      await server.shutdown();
      await Deno.remove(root, { recursive: true });
    }
  }
});
