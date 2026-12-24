// SPDX-License-Identifier: LGPL-3.0-only
import {
  createLocalHost,
  createLocalLifetime,
  type Forward,
  forward,
  hostForSettings,
  type LocalHost,
  type PipedProcess,
} from "../mod.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function temporary<T>(use: (path: string) => Promise<T>): Promise<T> {
  const scratch = Deno.env.get("TMPDIR");
  expect(scratch, "TMPDIR must name a disk-backed workspace");
  const root = await Deno.makeTempDir({ dir: scratch, prefix: "local-" });
  try {
    return await use(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

async function rejects(action: () => unknown | Promise<unknown>) {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error("Expected rejection");
}

Deno.test("local host uses bounded bytes and does not follow links", async () => {
  await temporary(async (root) => {
    const host = await createLocalHost(root);
    const bytes = new TextEncoder().encode("abcdef");
    await host.files.write("value", bytes);
    await Deno.symlink("value", `${root}/link`);
    await Deno.mkdir(`${root}/folder`);
    await Deno.symlink("folder", `${root}/directory-link`);
    const result = await host.files.read("value", { offset: 2, maxBytes: 2 });
    expect(
      new TextDecoder().decode(result.bytes) === "cd" && result.truncated,
      "Unexpected partial read",
    );
    expect(
      (await host.files.stat("link")).kind === "symlink",
      "Stat followed a link",
    );
    expect(
      (await host.files.stat("directory-link/")).kind === "symlink",
      "Trailing slash followed a link",
    );
    await rejects(() => host.files.list("directory-link/"));
    await rejects(() => host.files.read("link"));
    await rejects(() => host.files.read("../outside"));
    const first = await host.files.list(root, { limit: 1 });
    const last = await host.files.list(root, { cursor: first.nextCursor });
    expect(
      first.entries[0]?.name === "directory-link" &&
        last.entries.map((entry) => entry.name).join(",") ===
          "folder,link,value",
      "File cursor was unstable",
    );

    const output = await host.process.run({
      command: "sh",
      args: ["-c", "printf abcdef"],
      maxBytes: 4,
    });
    expect(
      output.exit.kind === "exited" && output.exit.code === 0,
      "Child failed",
    );
    expect(
      output.truncated && new TextDecoder().decode(output.stdout) === "abcd",
      "Output did not honor its byte limit",
    );
  });
});

function exists(pid: number): boolean {
  try {
    Deno.kill(pid, "SIGCONT");
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

/** Aborts a run once its script has written `pid`; gives the PID and the outcome. */
async function abortRun(
  directory: string,
  script: string,
  reason: Error,
  stdin?: Uint8Array,
) {
  const host = await createLocalHost(directory);
  const abort = new AbortController();
  const run = rejects(() =>
    host.process.run(
      { command: "sh", args: ["-c", script], stdin },
      abort.signal,
    )
  );
  const path = `${directory}/pid`;
  while (!await Deno.stat(path).catch(() => undefined)) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const pid = Number(await Deno.readTextFile(path));
  abort.abort(reason);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve("still waiting"), 5000);
  });
  const outcome = await Promise.race([run, late]);
  clearTimeout(timer);
  return { pid, outcome, run };
}

Deno.test("an aborted run settles and leaves no descendant or write behind", async () => {
  await temporary(async (root) => {
    // More than a pipe takes, so the write stays blocked on the descendant.
    const stdin = new Uint8Array(1 << 20);
    const cases = [
      { script: "sleep 30 & echo $! > new; mv new pid; wait" },
      {
        script: "exec 3<&0; sleep 30 <&3 & echo $! > new; mv new pid; wait",
        stdin,
      },
      // Not reachable any more, but the caller is not held up by it.
      {
        script:
          "exec 3<&0; setsid sh -c 'echo $$ > new; mv new pid; exec sleep 30' <&3 & wait",
        stdin,
        escapes: true,
      },
    ];
    for (const [index, { script, stdin, escapes }] of cases.entries()) {
      const directory = `${root}/${index}`;
      await Deno.mkdir(directory);
      const reason = new Error("Caller gave up");
      const { pid, outcome, run } = await abortRun(
        directory,
        script,
        reason,
        stdin,
      );
      try {
        expect(outcome === reason, `Aborted run ${index} is ${outcome}`);
        expect(!escapes || exists(pid), "The descendant did not escape");
        // A killed process exists until it is reaped.
        for (let tries = 0; !escapes && exists(pid); tries++) {
          expect(tries < 400, `Run ${index} left a descendant behind`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      } finally {
        if (exists(pid)) Deno.kill(pid, "SIGKILL");
        await run;
      }
    }
  });
});

Deno.test({
  name: "an aborted run settles without the permission to signal its group",
  permissions: { env: true, read: true, run: ["sh"], write: true },
  async fn() {
    await temporary(async (root) => {
      const reason = new Error("Caller gave up");
      const { outcome } = await abortRun(
        root,
        "sleep 1 & echo $! > new; mv new pid; wait",
        reason,
      );
      expect(outcome === reason, `Aborted run is ${outcome}`);
    });
  },
});

Deno.test("lifetime close shuts a real loopback forward and child pipe", async () => {
  await temporary(async (root) => {
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response("through the forward"),
    );
    const lifetime = createLocalLifetime(await createLocalHost(root));
    try {
      const launch = new AbortController();
      const child = await lifetime.host.process.pipe(
        { command: "cat" },
        launch.signal,
      );
      const writer = child.stdin.getWriter();
      const reader = child.stdout.getReader();
      try {
        launch.abort();
        await writer.write(new TextEncoder().encode("pipe"));
        const output = await reader.read();
        expect(
          new TextDecoder().decode(output.value) === "pipe",
          "Launch signal killed the running child",
        );
      } finally {
        writer.releaseLock();
        reader.releaseLock();
      }
      const route = await lifetime.host.forward({ port: server.addr.port });
      expect(
        await (await fetch(route.address)).text() === "through the forward",
        "Forward did not carry bytes",
      );
      const handles = () => lifetime.activeHandles;
      expect(handles() === 2, "Handles were not adopted");
      const stopped = lifetime.close();
      expect(lifetime.signal.aborted, "Close did not abort synchronously");
      expect(
        stopped === lifetime.close(),
        "Repeated close returned a different cleanup",
      );
      await stopped;
      expect(handles() === 0, "Close leaked a handle");
      expect(
        (await child.exited).kind === "signaled",
        "Close did not kill the child",
      );
      await route.closed;
      await rejects(() => fetch(route.address));
      await rejects(() => lifetime.host.files.stat(root));
    } finally {
      await lifetime.close();
      await server.shutdown();
    }
  });
});

Deno.test("local process close gives a child time to finish its TERM handler", async () => {
  await temporary(async (root) => {
    const host = await createLocalHost(root);
    const child = await host.process.pipe({
      command: Deno.execPath(),
      args: [
        "eval",
        `Deno.addSignalListener("SIGTERM", () => Deno.exit(17));
        console.log("ready"); setInterval(() => {}, 1000);`,
      ],
    });
    try {
      const reader = child.stdout.getReader();
      const ready = await reader.read();
      reader.releaseLock();
      expect(
        new TextDecoder().decode(ready.value).trim() === "ready",
        "Child did not install handler",
      );
      await child.close();
      const exit = await child.exited;
      expect(
        exit.kind === "exited" && exit.code === 17,
        "Process did not finish its TERM handler",
      );
    } finally {
      await child.close();
    }
  });
});

function fakeHost(): LocalHost {
  const unavailable = () =>
    Promise.reject(new Error("No fixture implementation"));
  return {
    home: "/fixture",
    process: {
      which: unavailable,
      env: unavailable,
      run: unavailable,
      pipe: unavailable,
    },
    forward: unavailable,
    files: {
      stat: unavailable,
      read: unavailable,
      list: unavailable,
      mkdir: unavailable,
      write: unavailable,
    },
  };
}

Deno.test("lifetime close waits for all operations and suppresses late results", async () => {
  const reads = Promise.withResolvers<never>();
  const wait = () => reads.promise;
  const opened = Promise.withResolvers<Forward>();
  const started = Promise.withResolvers<PipedProcess>();
  const routes = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<never>();
  const seenSignals: AbortSignal[] = [];
  function check(signal?: AbortSignal) {
    expect(signal, "Host did not receive a lifetime signal");
    seenSignals.push(signal);
    return wait();
  }
  const lifetime = createLocalLifetime({
    ...fakeHost(),
    process: {
      which: (_name, signal) => check(signal),
      env: (_name, signal) => check(signal),
      run: (_input, signal) => check(signal),
      pipe: () => started.promise,
    },
    forward: () => opened.promise,
    files: {
      stat: (_path, signal) => check(signal),
      read: (_path, _options, signal) => check(signal),
      list: (_path, _options, signal) => check(signal),
      write: (_path, _data, signal) => check(signal),
      mkdir: (_path, _options, signal) => check(signal),
    },
  });
  const { files, process, forward } = lifetime.host;
  const results = Promise.allSettled([
    process.which("read"),
    process.env("read"),
    process.run({ command: "run" }),
    files.stat("read"),
    files.read("read"),
    files.list("read"),
    files.write("write", new Uint8Array()),
    files.mkdir("mkdir"),
    process.pipe({ command: "pipe" }),
    forward({ port: 1 }),
  ]);
  await Promise.resolve();
  let closedAll = false;
  const cleanup = lifetime.close().then(() => {
    closedAll = true;
  });
  await Promise.resolve();
  expect(
    seenSignals.length === 8 && seenSignals.every(({ aborted }) => aborted),
    "Operations did not receive the close",
  );
  let closed = 0;
  opened.resolve({
    address: "http://127.0.0.1:1",
    closed: routes.promise,
    close: () => {
      closed++;
      return routes.promise;
    },
  });
  started.resolve({
    stdin: new WritableStream(),
    stdout: new ReadableStream(),
    exited: exited.promise,
    signal: () => Promise.resolve(),
    close: () => {
      closed++;
      return Promise.resolve();
    },
  });
  routes.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(!closedAll, "Close finished while host operations were pending");
  reads.resolve({} as never);
  await cleanup;
  expect(
    closed === 2 && lifetime.activeHandles === 0,
    "Late handles were not closed",
  );
  expect(
    (await results).every((result) =>
      result.status === "rejected" && result.reason.name === "AbortError"
    ),
    "A closed operation returned a late result",
  );
});

Deno.test("late handle close errors are reported by lifetime close", async () => {
  const opened = Promise.withResolvers<Forward>();
  const cause = new Error("Native forward close failed");
  const lifetime = createLocalLifetime({
    ...fakeHost(),
    forward: () => opened.promise,
  });
  const launch = Promise.allSettled([lifetime.host.forward({ port: 1 })]);
  await Promise.resolve();
  const cleanup = Promise.allSettled([lifetime.close()]);
  opened.resolve({
    address: "http://127.0.0.1:1",
    closed: new Promise(() => {}),
    close: () => Promise.reject(cause),
  });
  const [result] = await cleanup;
  expect(
    result.status === "rejected" && result.reason instanceof AggregateError &&
      result.reason.errors.includes(cause),
    "Close discarded the late close error",
  );
  expect((await launch)[0].status === "rejected", "Late forward escaped");
});

Deno.test("forward accepts only loopback targets and valid ports", async () => {
  await rejects(() => forward({ port: 0 }));
  await rejects(() => forward({ port: 65536 }));
  await rejects(() => forward({ port: 80, host: "192.0.2.1" }));
});

Deno.test("host for settings uses home, then cwd, and requires one", async () => {
  await temporary(async (root) => {
    await Deno.mkdir(`${root}/home`);
    await Deno.mkdir(`${root}/cwd`);
    const real = await Deno.realPath(root);
    expect(
      (await hostForSettings({ home: `${root}/home`, cwd: `${root}/cwd` }))
        .home === `${real}/home`,
      "Home setting was not preferred",
    );
    expect(
      (await hostForSettings({ cwd: `${root}/cwd` })).home === `${real}/cwd`,
      "Cwd was not the fallback",
    );
    expect(
      await rejects(() => hostForSettings({ home: 7 })) instanceof TypeError,
      "Missing home was accepted",
    );
    await rejects(() => createLocalHost("/"));
  });
});
