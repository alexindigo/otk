// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  Call,
  EnvironmentView,
  Process,
  ProcessInput,
} from "@otk/contract";
import {
  CONTAINER_PROBE_TIMEOUT_MS,
  createShellEnvironmentProbe,
  DEFAULT_PID_START_TOLERANCE_MS,
  DEFAULT_SHELL_STALL_MS,
  evaluateShellProcessLiveness,
  evaluateShellStall,
  isLoopbackServiceUrl,
  LINUX_CLK_TCK,
  parseProcNetTcpListenInodes,
  parseProcStat,
  parseProcStatBootTimeSec,
  procStartTimeMs,
  shellCommandPreview,
} from "../shell-liveness.ts";

Deno.test("Linux stat parsers preserve comm parentheses and compute wall-clock starts", () => {
  const fields = ["S", ...Array(18).fill("0"), "12345", "999"];
  assertEquals(parseProcStat(`42 (a job (with) parens)) ${fields.join(" ")}`), {
    state: "S",
    startTicks: 12345,
  });
  for (
    const raw of [
      "",
      "no parens",
      "42 (short) S 0",
      "42 (bad) " + fields.map((v, i) => i === 19 ? "oops" : v).join(" "),
    ]
  ) {
    assertEquals(parseProcStat(raw), undefined);
  }
  assertEquals(
    parseProcStatBootTimeSec("cpu 1 2\nbtime 1000\nprocesses 1"),
    1000,
  );
  assertEquals(parseProcStatBootTimeSec("btime nope"), undefined);
  assertEquals(LINUX_CLK_TCK, 100);
  assertEquals(procStartTimeMs(1000, 12345, LINUX_CLK_TCK), 1_123_450);
  assertEquals(procStartTimeMs(1, 1, 0), undefined);
});

Deno.test("TCP inode parser accepts only the exact listening IPv4 or IPv6 port", () => {
  const row = (local: string, state: string, inode: string) =>
    `0: ${local} 00000000:0000 ${state} 0:0 00:0 0 1000 0 ${inode} 1`;
  const raw = [
    "sl local_address rem_address st tx_queue rx_queue inode",
    row("0100007F:0FA0", "0A", "123"),
    row("00000000000000000000000001000000:0fa0", "0a", "456"),
    row("0100007F:0FA0", "01", "789"),
    row("0100007F:0FA1", "0A", "999"),
    row("0100007F:0FA0", "0A", "0"),
    row("0100007F:0FA0", "0A", "invalid"),
    "short",
  ].join("\n");
  assertEquals(parseProcNetTcpListenInodes(raw, 4000), new Set(["123", "456"]));
  for (const port of [0, -1, 65536, 1.5, NaN]) {
    assertEquals(parseProcNetTcpListenInodes(raw, port), new Set());
  }
});

Deno.test("loopback URLs are exact hosts, not lookalikes or forwarded-address guesses", () => {
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assertEquals(isLoopbackServiceUrl(`http://${host}:4000`), true);
  }
  for (
    const url of [
      "no url",
      "http://localhost.evil:4000",
      "http://192.168.1.2",
      "http://127.0.0.2",
    ]
  ) {
    assertEquals(isLoopbackServiceUrl(url), false);
  }
});

Deno.test("PID liveness fails open and rejects absent, zombie and reused processes", () => {
  assertEquals(DEFAULT_PID_START_TOLERANCE_MS, 60_000);
  assertEquals(evaluateShellProcessLiveness(undefined, 100), "unknown");
  assertEquals(evaluateShellProcessLiveness({ exists: false }, 100), "dead");
  for (const state of ["Z", "X", "x"]) {
    assertEquals(
      evaluateShellProcessLiveness({ exists: true, state }, 100),
      "dead",
    );
  }
  assertEquals(
    evaluateShellProcessLiveness({ exists: true, state: "S" }, 100),
    "alive",
  );
  assertEquals(
    evaluateShellProcessLiveness({ exists: true, startTimeMs: 60_100 }, 100),
    "alive",
  );
  assertEquals(
    evaluateShellProcessLiveness({ exists: true, startTimeMs: 60_101 }, 100),
    "dead",
  );
  assertEquals(
    evaluateShellProcessLiveness({ exists: true, startTimeMs: 1 }, 100_000),
    "dead",
  );
  assertEquals(
    evaluateShellProcessLiveness({ exists: true, startTimeMs: 1 }, NaN),
    "alive",
  );
});

Deno.test("stall verdict requires readable stagnant output and an idle session", () => {
  assertEquals(DEFAULT_SHELL_STALL_MS, 600_000);
  const input = {
    sessionRunning: false,
    fileExists: true,
    lastProgressAt: 100,
    now: 600_100,
  };
  assertEquals(evaluateShellStall(input), 100);
  assertEquals(evaluateShellStall({ ...input, now: 600_099 }), undefined);
  assertEquals(
    evaluateShellStall({ ...input, sessionRunning: true }),
    undefined,
  );
  assertEquals(evaluateShellStall({ ...input, fileExists: false }), undefined);
  assertEquals(
    evaluateShellStall({ ...input, lastProgressAt: NaN }),
    undefined,
  );
  assertEquals(evaluateShellStall({ ...input, thresholdMs: 1 }), 100);
});

Deno.test("command previews normalize whitespace without inventing missing commands", () => {
  assertEquals(shellCommandPreview(undefined), undefined);
  assertEquals(shellCommandPreview(" \n\t "), undefined);
  assertEquals(
    shellCommandPreview("  python3\n  script.py "),
    "python3 script.py",
  );
  assertEquals(shellCommandPreview("abcdef", 3), "abc");
  assertEquals(shellCommandPreview("abcdef", 0), undefined);
  assertEquals(shellCommandPreview("a".repeat(200))?.length, 160);
});

const service = {
  endpoint: { url: "http://127.0.0.1:4000" },
  pid: 42,
  version: "2.5.1",
};
const shells = [{ id: "sh_a", pid: 123, file: "/output/a.out" }, {
  id: "sh_b",
  pid: 456,
}];

function containerProbeFixture(
  options: {
    code?: number;
    fail?: "run" | "output" | "wait";
    noWait?: boolean;
    abort?: boolean;
  } = {},
) {
  const calls: { step: string; call: Call }[] = [];
  let input: ProcessInput | undefined, cancelled = 0;
  const controller = new AbortController();
  const output = {
    sh_a: {
      process: { exists: false },
      file: { exists: true, size: 3, mtimeMs: 100 },
    },
    sh_b: { process: { exists: true, state: "S", startTimeMs: 200 } },
  };
  const process = {
    run(value: ProcessInput, call: Call) {
      calls.push({ step: "run", call });
      input = value;
      if (options.fail === "run") return Promise.reject(new Error("offline"));
      return Promise.resolve({ handle: "batch" });
    },
    output({ handle }: { handle: string }, call: Call) {
      assertEquals(handle, "batch");
      calls.push({ step: "output", call });
      if (options.fail === "output") return Promise.reject(new Error("output"));
      return Promise.resolve({
        stdout: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode(JSON.stringify(output)));
            c.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
          },
        }),
      });
    },
    ...(options.noWait ? {} : {
      wait({ handle }: { handle: string }, call: Call) {
        assertEquals(handle, "batch");
        calls.push({ step: "wait", call });
        if (options.abort) controller.abort();
        if (options.fail === "wait") return Promise.reject(new Error("wait"));
        return Promise.resolve({ code: options.code ?? 0 });
      },
    }),
  } as unknown as Process;
  const environment: EnvironmentView = {
    id: "container",
    epoch: 1,
    facets: { process },
  };
  return {
    probe: createShellEnvironmentProbe(() => environment),
    controller,
    calls,
    output,
    input: () => input,
    cancelled: () => cancelled,
  };
}

Deno.test("managed probe batches PIDs and files through the process contract and joins stream cleanup", async () => {
  for (const noWait of [false, true]) {
    const fixture = containerProbeFixture({ noWait });
    const result = await fixture.probe(
      shells,
      service,
      fixture.controller.signal,
    );
    assertEquals(result, new Map(Object.entries(fixture.output)));
    assertEquals(
      fixture.calls.map(({ step }) => step),
      noWait ? ["run", "output"] : ["run", "output", "wait"],
    );
    assertEquals(fixture.input()?.argv.slice(0, 2), ["python3", "-c"]);
    assertEquals(
      JSON.parse(new TextDecoder().decode(fixture.input()?.stdin)),
      shells,
    );
    const call = fixture.calls[0].call;
    assert(call.signal !== fixture.controller.signal);
    assert(fixture.calls.every((entry) => entry.call === call));
    assertEquals(fixture.cancelled(), 1);
    assertEquals(CONTAINER_PROBE_TIMEOUT_MS, 5_000);
  }
});

Deno.test("managed probe fails open on process errors, nonzero exits and cancellation", async () => {
  for (
    const options of [{ fail: "run" }, { fail: "output" }, { fail: "wait" }, {
      code: 1,
      fail: undefined,
    }, { abort: true, fail: undefined }] as const
  ) {
    const fixture = containerProbeFixture(options);
    assertEquals(
      await fixture.probe(shells, service, fixture.controller.signal),
      new Map(),
    );
    if (options.fail !== "run" && options.fail !== "output") {
      assertEquals(fixture.cancelled(), 1);
    }
  }
  const fixture = containerProbeFixture();
  fixture.controller.abort();
  assertEquals(
    await fixture.probe(shells, service, fixture.controller.signal),
    new Map(),
  );
  assertEquals(fixture.calls.length, 0);
});

Deno.test("host probe verifies service socket ownership before reading any shell PID or file", async () => {
  if (Deno.build.os !== "linux") return;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("ok"),
  );
  const probe = createShellEnvironmentProbe();
  const signal = new AbortController().signal;
  const local = {
    ...service,
    endpoint: { url: `http://127.0.0.1:${server.addr.port}` },
  };
  const root = await Deno.makeTempDir({ prefix: "shell-probe-" });
  const file = `${root}/shell.out`;
  try {
    await Deno.writeTextFile(file, "hello");
    const targets = [{ id: "live", pid: Deno.pid, file }, {
      id: "dead",
      pid: 2_147_483_647,
    }, { id: "unknown" }];
    for (
      const unverified of [
        local, // Fake native PID: the actual listener belongs to this Deno process.
        { ...local, pid: 1 },
        { ...local, pid: 1.5 },
        { ...local, pid: 2_147_483_647 },
        { ...local, endpoint: { url: "http://192.0.2.1:4000" } },
        { ...local, endpoint: { url: "invalid" } },
      ]
    ) assertEquals(await probe(targets, unverified, signal), new Map());
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
});

/** Stable /proc fixture: a test runner's own transient FDs can disappear while
 * scanning, which correctly makes a real probe fail open rather than prove it. */
function hostProcFixture(
  failure?: "fd" | "stat" | "boot" | "tcp6" | "missing-ipv6" | "no-owner",
) {
  const original = {
    readTextFile: Deno.readTextFile,
    readDir: Deno.readDir,
    readLink: Deno.readLink,
    stat: Deno.stat,
  };
  const reads: string[] = [];
  Deno.readTextFile = ((path: string | URL) =>
    Promise.resolve().then(() => {
      reads.push(String(path));
      if (String(path) === "/proc/net/tcp6") {
        if (failure === "tcp6") throw new Deno.errors.PermissionDenied();
        if (failure === "missing-ipv6") throw new Deno.errors.NotFound();
        return "";
      }
      if (String(path) === "/proc/net/tcp") {
        return "header\n0: 0100007F:0FA0 00000000:0000 0A 0:0 00:0 0 1000 0 1234";
      }
      if (String(path) === "/proc/stat") {
        return failure === "boot" ? "" : "btime 1000";
      }
      if (String(path) === "/proc/999/stat") throw new Deno.errors.NotFound();
      if (failure === "stat") throw new Deno.errors.PermissionDenied();
      return `123 (job) S ${[...Array(18).fill("0"), "200"].join(" ")}`;
    })) as typeof Deno.readTextFile;
  Deno.readDir = (async function* () {
    yield { name: "3", isFile: false, isDirectory: false, isSymlink: true };
  }) as typeof Deno.readDir;
  Deno.readLink = () =>
    Promise.resolve().then(() => {
      if (failure === "fd") throw new Deno.errors.NotFound();
      return failure === "no-owner" ? "socket:[9999]" : "socket:[1234]";
    });
  Deno.stat = (() =>
    Promise.resolve(
      { size: 5, mtime: new Date(100) } as Deno.FileInfo,
    )) as typeof Deno.stat;
  return {
    reads,
    restore() {
      Object.assign(Deno, original);
    },
  };
}

Deno.test("verified host probe uses boot time and start ticks, reports ENOENT, and fails open at every uncertain boundary", async () => {
  if (Deno.build.os !== "linux") return;
  for (
    const failure of [
      undefined,
      "fd",
      "stat",
      "boot",
      "tcp6",
      "missing-ipv6",
      "no-owner",
    ] as const
  ) {
    const fixture = hostProcFixture(failure);
    try {
      const probe = createShellEnvironmentProbe();
      const result = await probe(
        [{ id: "live", pid: 123, file: "/output" }, { id: "dead", pid: 999 }],
        service,
        new AbortController().signal,
      );
      if (
        failure === "fd" || failure === "boot" || failure === "tcp6" ||
        failure === "no-owner"
      ) {
        assertEquals(result, new Map());
        assertEquals(fixture.reads.includes("/proc/123/stat"), false);
      } else {
        assertEquals(result.get("dead")?.process, { exists: false });
        assertEquals(
          result.get("live")?.process,
          failure === "stat" ? undefined : {
            exists: true,
            state: "S",
            startTimeMs: 1_002_000,
          },
        );
        assertEquals(result.get("live")?.file, {
          exists: true,
          size: 5,
          mtimeMs: 100,
        });
      }
    } finally {
      fixture.restore();
    }
  }
});
