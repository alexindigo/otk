// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  abortAttachedProcess,
  containerEnvironmentView,
  type ContainerStart,
  launcherReady,
  processOutcome,
  signalArgs,
} from "../environment-view.ts";
import { processLauncher, processSignaller } from "../process-launcher.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const pgid = 42;
const call = { signal: new AbortController().signal };

function fixture(missing = 1) {
  const output = Promise.withResolvers<Deno.CommandStatus>();
  const input: unknown[] = [];
  const runs: (readonly string[])[] = [];
  const spawns: (readonly string[])[] = [];
  let current: ContainerStart | undefined = {
    container: "container-id",
    epoch: 7,
  };
  let python = true;
  const profile = { key: "profile", home: "/home/test" };
  const runner = {
    run(args: readonly string[]) {
      runs.push(args);
      if (args.includes(processSignaller)) input.push(args.at(-1));
      const last = args.at(-1);
      const stdout = last === "python3" && python
        ? "/usr/bin/python3\n"
        : last === "HOME"
        ? "/home/test\n"
        : "";
      return Promise.resolve({
        code: stdout || args.includes(processSignaller) ? 0 : missing,
        stdout,
        stderr: "",
      });
    },
    spawn(args: readonly string[]) {
      spawns.push(args);
      return {
        status: output.promise,
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("out"));
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode("otk-process "));
            controller.enqueue(encoder.encode(`${pgid}\nerr`));
            controller.close();
          },
        }),
        stdin: new WritableStream<Uint8Array>({
          write(value) {
            input.push(decoder.decode(value));
          },
          close() {
            input.push("closed");
          },
        }),
      };
    },
  };
  function status() {
    return current;
  }
  function view(instance = "instance") {
    return containerEnvironmentView({ profile, status, instance, runner });
  }
  return {
    markStopped() {
      current = undefined;
    },
    markStarted() {
      current = { epoch: 8, container: "container-id" };
    },
    withoutPython() {
      python = false;
    },
    exit(code = 0) {
      output.resolve({ code, success: code === 0, signal: null });
    },
    loseStatus() {
      output.reject(new Error("status unavailable"));
    },
    view,
    input,
    runs,
    spawns,
  };
}

Deno.test("dash command lookup reports a missing executable without treating other exec failures as missing", async function dashWhich() {
  const process = fixture(127).view().facets.process!;
  assertEquals(await process.which({ name: "missing" }, call), {});
  await assertRejects(function missingLookupProgram() {
    return process.env({ name: "X" }, call);
  });
});

Deno.test("container view has epoch/home and uses argv for lookups and stdin for exec input", async function environmentArgv() {
  const f = fixture();
  const view = f.view();
  assertEquals(view.id, "profile");
  assertEquals(view.epoch, 7);
  assertEquals(view.facets.home, { path: "/home/test" });
  const p = view.facets.process!;
  const name = "$(not a command);";
  assertEquals(await p.which({ name }, call), {});
  assertEquals(await p.env({ name }, call), {});
  assertEquals(await p.env({ name: "HOME" }, call), { value: "/home/test" });
  assertEquals(f.runs, [
    [
      "exec",
      "-i",
      "--detach-keys=",
      "container-id",
      "sh",
      "-c",
      'command -v "$1"',
      "sh",
      name,
    ],
    ["exec", "-i", "--detach-keys=", "container-id", "printenv", "--", name],
    ["exec", "-i", "--detach-keys=", "container-id", "printenv", "--", "HOME"],
  ]);
  const process = await p.pipe!({
    argv: ["private-argv"],
    env: { SECRET: "sentinel" },
  }, call);
  const writer = process.stdin.getWriter();
  await writer.write(encoder.encode("payload"));
  await writer.close();
  assertEquals(f.spawns, [[
    "exec",
    "-i",
    "--detach-keys=",
    "container-id",
    "python3",
    "-c",
    processLauncher,
  ]]);
  assertEquals(
    String(f.input[0]).split("\n")[1],
    '{"argv":["private-argv"],"env":{"SECRET":"sentinel"}}',
  );
  assertEquals(f.input.slice(1), ["payload", "closed"]);
  assertEquals(await new Response(process.stdout).text(), "out");
  assertEquals(await new Response(process.stderr).text(), "err");
  f.exit();
});

Deno.test("run and pipe pass unset names to the launcher", async function passUnset() {
  for (const kind of ["run", "pipe"] as const) {
    const f = fixture();
    const p = f.view().facets.process!;
    await p[kind]!({ argv: ["cat"], unset: ["INHERITED"] }, call);
    assertEquals(
      String(f.input[0]).split("\n")[1],
      '{"argv":["cat"],"env":{},"unset":["INHERITED"]}',
    );
    f.exit();
  }
});

Deno.test("attached run handles expose output and are fenced by instance and epoch", async function handleOwnership() {
  const f = fixture();
  const p = f.view().facets.process!;
  const other = f.view("other-instance").facets.process!;
  const { handle } = await p.run({
    argv: ["cat"],
    stdin: encoder.encode("payload"),
  }, call);
  assertEquals(await p.owned({}, call), { items: [handle] });
  assertEquals(await p.state({ handle }, call), { state: "running" });
  assertEquals(await other.owned({}, call), { items: [] });
  const denied = await assertRejects(function foreignHandle() {
    return other.signal({ handle, signal: "TERM" }, call);
  });
  assertEquals(denied, {
    outcome: "rejected",
    code: "not-owned",
    text: "This process is not owned by this instance",
  });
  await p.signal({ handle, signal: "TERM" }, call);
  assertEquals(f.runs.at(-1), [
    "exec",
    "--detach-keys=",
    "container-id",
    "python3",
    "-c",
    processSignaller,
    `${pgid}`,
    "TERM",
  ]);
  const before = f.runs.length;
  assertEquals(
    await assertRejects(function disallowedSignal() {
      return p.signal({ handle, signal: "STOP" }, call);
    }),
    {
      outcome: "rejected",
      code: "process-signal",
      text: "Invalid process signal",
    },
  );
  assertEquals(f.runs.length, before);
  assertEquals(f.input.includes("payload"), true);
  f.exit();
  await Promise.resolve();
  assertEquals(await p.state({ handle }, call), { state: "exited" });
  assertEquals(await p.owned({}, call), { items: [] });
  assertEquals(
    await new Response((await p.output({ handle }, call)).stdout).text(),
    "out",
  );
  f.markStopped();
  assertEquals(await p.state({ handle }, call), { state: "stale" });
  f.markStarted();
  const next = f.view();
  assertEquals(next.epoch, 8);
  assertEquals(await next.facets.process!.state({ handle }, call), {
    state: "stale",
  });
  assertEquals(await p.state({ handle }, call), { state: "stale" });
});

Deno.test("a process outcome is the reported exit code, or unknown without one", function readOutcome() {
  assertEquals(processOutcome({ code: 0, signal: null }), { code: 0 });
  assertEquals(processOutcome({ code: 143, signal: null }), { code: 143 });
  assertEquals(processOutcome({ code: 137, signal: "SIGKILL" }), {});
  assertEquals(processOutcome(), {});
});

Deno.test("a process outcome is unknown for the codes Podman uses for its own failures", function readPodmanFailure() {
  for (const code of [125, 255]) {
    assertEquals(processOutcome({ code, signal: null }), {});
  }
  for (const code of [1, 126, 127, 143, 254]) {
    assertEquals(processOutcome({ code, signal: null }), { code });
  }
});

Deno.test("wait reports the outcome of run and pipe handles to every waiter, before and after the exit", async function waitForOutcome() {
  for (const kind of ["run", "pipe"] as const) {
    const f = fixture();
    const p = f.view().facets.process!;
    const { handle } = await p[kind]!({ argv: ["cat"] }, call);
    const events: string[] = [];
    const waiters = ["first", "second"].map(async function observe(name) {
      const outcome = await p.wait!({ handle }, call);
      events.push(name);
      return outcome;
    });
    assertEquals(await p.state({ handle }, call), { state: "running" });
    assertEquals(events, []);
    f.exit(7);
    assertEquals(await Promise.all(waiters), [{ code: 7 }, { code: 7 }]);
    assertEquals(events, ["first", "second"]);
    assertEquals(await p.state({ handle }, call), { state: "exited" });
    assertEquals(await p.wait!({ handle }, call), { code: 7 });
  }
});

Deno.test("wait reports an unknown outcome when the process status cannot be read", async function waitWithoutStatus() {
  const f = fixture();
  const p = f.view().facets.process!;
  const { handle } = await p.run({ argv: ["cat"] }, call);
  const waiting = p.wait!({ handle }, call);
  f.loseStatus();
  assertEquals(await waiting, {});
  assertEquals(await p.wait!({ handle }, call), {});
});

Deno.test("aborting a wait stops only that waiter and leaves the process running", async function abortWait() {
  const f = fixture();
  const p = f.view().facets.process!;
  const { handle } = await p.pipe!({ argv: ["cat"] }, call);
  const controller = new AbortController();
  const aborted = p.wait!({ handle }, { signal: controller.signal });
  const waiting = p.wait!({ handle }, call);
  const reason = new Error("stop waiting");
  const before = f.runs.length;
  controller.abort(reason);
  assertEquals(await aborted.catch((error) => error), reason);
  assertEquals(await p.state({ handle }, call), { state: "running" });
  assertEquals(f.runs.length, before);
  assertEquals(f.input.includes("closed"), false);
  f.exit();
  assertEquals(await waiting, { code: 0 });
});

Deno.test("wait refuses unowned and stale handles", async function fenceWait() {
  const f = fixture();
  const p = f.view().facets.process!;
  const { handle } = await p.run({ argv: ["cat"] }, call);
  function code(process: typeof p, handle: string) {
    return process.wait!({ handle }, call).catch((failure) => failure.code);
  }
  assertEquals(await code(p, "unknown"), "not-owned");
  assertEquals(
    await code(f.view("other-instance").facets.process!, handle),
    "not-owned",
  );
  f.markStarted();
  assertEquals(await code(p, handle), "stale-epoch");
  assertEquals(await code(f.view().facets.process!, handle), "stale-epoch");
  f.exit();
});

Deno.test("process-group signal argv admits only the fixed signals and positive numeric groups", function signalCommand() {
  for (const name of ["TERM", "KILL", "INT", "HUP"]) {
    assertEquals(signalArgs("container", 42, name), [
      "exec",
      "--detach-keys=",
      "container",
      "python3",
      "-c",
      processSignaller,
      "42",
      name,
    ]);
  }
  for (const pgid of [0, -9, NaN, 2.5, "42" as unknown as number]) {
    assertThrows(function invalidGroup() {
      signalArgs("container", pgid, "TERM");
    });
  }
  assertThrows(function invalidSignal() {
    signalArgs("container", 42, "STOP");
  });
});

Deno.test("unsupported operations and missing python reject with contract failures", async function processUnavailable() {
  const f = fixture();
  const p = f.view().facets.process!;
  const unsupported = {
    outcome: "rejected",
    code: "unsupported",
    text: "Not supported in this container yet",
  };
  assertEquals(
    await assertRejects(function spawn() {
      return p.spawn({ argv: ["cat"] }, call);
    }),
    unsupported,
  );
  assertEquals(
    await assertRejects(function adopt() {
      return p.adopt({ pid: 1 }, call);
    }),
    unsupported,
  );
  f.withoutPython();
  const dependency = {
    outcome: "unavailable",
    code: "dependency-missing",
    text: "python3 is needed in this container",
  };
  assertEquals(
    await assertRejects(function pipe() {
      return p.pipe!({ argv: ["cat"] }, call);
    }),
    dependency,
  );
  assertEquals(
    await assertRejects(function run() {
      return p.run({ argv: ["cat"] }, call);
    }),
    dependency,
  );
  assertEquals(f.spawns, []);
});

Deno.test("every operation on an old view is fenced except the stale handle read", async function oldViewFence() {
  const f = fixture();
  const old = f.view().facets.process!;
  f.markStarted();
  const failure = {
    outcome: "unavailable",
    code: "stale-epoch",
    text: "This container has restarted",
  };
  assertEquals(
    await assertRejects(function lookup() {
      return old.which({ name: "cat" }, call);
    }),
    failure,
  );
  assertEquals(
    await assertRejects(function detached() {
      return old.spawn({ argv: ["cat"] }, call);
    }),
    failure,
  );
  assertEquals(
    await assertRejects(function observation() {
      return old.adopt({ pid: 1 }, call);
    }),
    failure,
  );
  assertEquals(f.runs.length, 0);
  assertEquals(f.spawns.length, 0);
});

Deno.test("abort initiates stdin closure before requesting process-group termination", async function abortOrder() {
  const events: string[] = [];
  const blocked = Promise.withResolvers<void>();
  await abortAttachedProcess(
    function close() {
      events.push("close");
      return blocked.promise;
    },
    function terminate(name) {
      events.push(name);
      return Promise.resolve();
    },
    blocked.promise,
    function wait(exited, grace) {
      assertEquals(exited, blocked.promise);
      assertEquals(grace, 5_000);
      events.push("wait");
      return Promise.resolve(false);
    },
  );
  assertEquals(events, ["close", "TERM", "wait", "KILL"]);
  blocked.resolve();

  const f = fixture();
  const signaler = new AbortController();
  const p = f.view().facets.process!;
  const proc = await p.pipe!({ argv: ["cat"] }, { signal: signaler.signal });
  signaler.abort();
  await Promise.resolve();
  assertEquals(f.input.slice(1), ["closed", "TERM"]);
  f.exit();
  await proc.stdin.abort();
  assertEquals(f.input.slice(1), ["closed", "TERM"]);
});

Deno.test("missing and malformed PID lines report launch-failed", async function rejectInvalidPidLine() {
  for (
    const line of [
      "",
      "otk-process 1\n",
      "otk-process 0\n",
      "otk-process 22",
      "not-a-pid\n",
      "otk-process 9999999999\n",
    ]
  ) {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(line));
        controller.close();
      },
    });
    assertEquals(
      await assertRejects(function readPid() {
        return launcherReady(stream);
      }),
      {
        outcome: "unavailable",
        code: "launch-failed",
        text: "Cannot start the container process",
      },
    );
  }
});

test("container file ignore checks use the active mapped checkout", async () => {
  const home = await tempDir("place-home-"),
    checkout = await tempDir("place-bind-");
  const outside = await tempDir("place-outside-");
  const place = "/home/test", path = place + "/checkout";
  await Deno.mkdir(home + "/checkout");
  const initialized = await new Deno.Command("git", {
    args: ["init", "-q", checkout],
  }).output();
  assertEquals(initialized.code, 0);
  await Deno.writeTextFile(checkout + "/.gitignore", "private/\n");
  await Deno.symlink(outside, checkout + "/escape");
  let epoch = 7;
  const { facets: { files } } = containerEnvironmentView({
    profile: { key: "profile", home: place },
    fileBinds: [{ path: place, local: home }, { path, local: checkout }],
    status: () => ({ container: "container-id", epoch }),
  });
  const input = { path, entries: ["private/", "visible"] };
  assert(files?.ignored);
  assertEquals(await files.ignored(input, call), { ignored: ["private/"] });
  const escaped = await files.ignored(
    { ...input, path: path + "/escape" },
    call,
  )
    .catch((reason) => reason);
  assertEquals(escaped?.code, "files.not-local");
  epoch++;
  const stale = await files.ignored(input, call).catch((reason) => reason);
  assertEquals(stale?.code, "stale-epoch");
});
