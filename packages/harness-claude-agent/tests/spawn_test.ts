// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { PipeInput, PipeResult } from "@otk/contract";
import {
  bareSignal,
  type ClaudeProcess,
  exitArguments,
  PlaceChild,
  TextTail,
} from "../spawn.ts";

const encoder = new TextEncoder(), decoder = new TextDecoder();

/** A process facet whose launch, output and exit the test decides. */
function scripted() {
  const launch = Promise.withResolvers<void>();
  const outcome = Promise.withResolvers<{ code?: number; signal?: string }>();
  const input = new TransformStream<Uint8Array, Uint8Array>();
  const output = new TransformStream<Uint8Array, Uint8Array>();
  const errors = new TransformStream<Uint8Array, Uint8Array>();
  const signals: string[] = [], launches: PipeInput[] = [];
  let pipeSignal: AbortSignal | undefined;
  const process: ClaudeProcess = {
    async pipe(request, { signal }): Promise<PipeResult> {
      launches.push(request);
      pipeSignal = signal;
      await launch.promise;
      return {
        handle: "h1",
        stdin: input.writable,
        stdout: output.readable,
        stderr: errors.readable,
      };
    },
    wait: () => outcome.promise,
    signal({ signal }) {
      signals.push(signal);
      return Promise.resolve({});
    },
  };
  return {
    process,
    launch,
    outcome,
    signals,
    launches,
    received: input.readable.getReader(),
    stdout: output.writable.getWriter(),
    stderr: errors.writable.getWriter(),
    pipeSignal: () => pipeSignal,
  };
}

function start(place: ReturnType<typeof scripted>) {
  const lifetime = new AbortController(), forwarded = new AbortController();
  const child = new PlaceChild(place.process, {
    command: "/usr/bin/claude",
    args: ["--verbose"],
    cwd: "/work",
    env: { SET: "1", REMOVED: undefined },
    signal: forwarded.signal,
  }, lifetime.signal);
  const events: unknown[][] = [];
  child.on("exit", (...args) => events.push(["exit", ...args]));
  child.on("error", (error) => events.push(["error", error.message]));
  return { child, events, lifetime, forwarded };
}

Deno.test("the child exists at once and input waits for the process", async () => {
  const place = scripted(), { child, events } = start(place);
  child.stdin.write("first\n");
  assertEquals([child.exitCode, child.killed], [null, false]);
  assertEquals(place.launches.map(({ argv, cwd, env }) => [argv, cwd, env]), [
    [["/usr/bin/claude", "--verbose"], "/work", { SET: "1" }],
  ]);
  assert(place.launches[0].unset?.includes("REMOVED"));
  place.launch.resolve();
  assertEquals(
    decoder.decode((await place.received.read()).value),
    "first\n",
  );
  const chunk = new Promise((resolve) => child.stdout.once("data", resolve));
  await place.stdout.write(encoder.encode("answer\n"));
  assertEquals(String(await chunk), "answer\n");
  assertEquals(events, []);
  place.outcome.resolve({ code: 0 });
  await child.ended;
  await Promise.resolve();
  assertEquals(events, [["exit", 0, null]]);
  assertEquals(child.exitCode, 0);
});

Deno.test("a failing exit keeps its code and the last diagnostics", async () => {
  const place = scripted(), { child, events } = start(place);
  place.launch.resolve();
  await place.stderr.write(encoder.encode("bad option"));
  place.outcome.resolve({ code: 7 });
  await child.ended;
  await Promise.resolve();
  assertEquals(events, [["exit", 7, null]]);
  assertStringIncludes(child.stderr.text, "bad option");
});

Deno.test("a process that cannot start is an error, never an exit", async () => {
  const place = scripted(), { child, events } = start(place);
  place.launch.reject({
    outcome: "unavailable",
    code: "launch-failed",
    text: "Cannot start the container process",
  });
  await child.ended;
  assertEquals(events, [["error", "Cannot start the container process"]]);
  assertEquals(child.exitCode, null);
  assertEquals(child.kill("SIGTERM"), false);
});

Deno.test("kill sends the bare signal name and stops after the exit", async () => {
  const place = scripted(), { child } = start(place);
  assertEquals(child.kill("SIGTERM"), true);
  assertEquals(child.killed, true);
  place.launch.resolve();
  while (!place.signals.length) {
    await new Promise((resolve) => setTimeout(resolve));
  }
  place.outcome.resolve({ code: 143 });
  await child.ended;
  assertEquals(child.kill("SIGKILL"), false);
  assertEquals(place.signals, ["TERM"]);
});

Deno.test("the SDK's forwarded signal and the adapter's lifetime each end the process", async () => {
  for (const owner of ["forwarded", "lifetime"] as const) {
    const place = scripted(), running = start(place);
    place.launch.resolve();
    assertEquals(place.pipeSignal()?.aborted, false);
    running[owner].abort();
    assertEquals(place.pipeSignal()?.aborted, true, owner);
    assertEquals(running.child.killed, true);
    // The exit of a process that is being stopped is still observed.
    place.outcome.resolve({ code: 143 });
    await running.child.ended;
    assertEquals(running.child.exitCode, 143);
  }
});

Deno.test("an outcome the place cannot tell is a failed exit, never a success", async () => {
  const place = scripted(), { child, events } = start(place);
  place.launch.resolve();
  place.outcome.resolve({});
  await child.ended;
  await Promise.resolve();
  assertEquals(events, [["exit", 1, null]]);
  assertEquals(child.exitCode, 1);
});

Deno.test("exit results map to Node's code or signal", () => {
  assertEquals(exitArguments({ code: 0 }), [0, null]);
  assertEquals(exitArguments({ code: 143 }), [143, null]);
  assertEquals(exitArguments({ signal: "TERM" }), [null, "SIGTERM"]);
  assertEquals(exitArguments({}), [1, null]);
  assertEquals(bareSignal("SIGINT"), "INT");
  assertEquals(bareSignal("HUP"), "HUP");
});

Deno.test("diagnostics keep only their end", () => {
  const tail = new TextTail(4);
  tail.add("abc");
  tail.add("def");
  assertEquals(tail.text, "cdef");
});
