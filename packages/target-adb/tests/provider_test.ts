// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import type { TargetRecord } from "@otk/target-contract";
import {
  adbArgs,
  type AdbCommandSpawner,
  adbWorkspaceDirectory,
  adbWorkspaceGuard,
  bindAdbAbort,
  boundedAdbText,
  buildAdbExecScript,
  buildAdbSyncScript,
  createAdbDeviceProvider,
  defaultAdbCommandSpawner,
  encodeAdbScript,
  quoteAdbShell,
  stopAdbProcess,
  stripAdbExitTrailer,
  validateAdbDeviceConfig,
} from "../mod.ts";
import { validateAdbTar } from "../tar.ts";

function record(workspace: string): TargetRecord {
  return {
    id: "phone",
    provider: "adb-device",
    label: "Phone",
    mode: "static",
    config: { serial: "A", workspace },
    capabilities: {},
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
  };
}
function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });
}
function localAdb(): {
  spawn: AdbCommandSpawner;
  scripts: string[];
  kills: string[];
} {
  const scripts: string[] = [], kills: string[] = [];
  const spawn: AdbCommandSpawner = (_binary, args, options) => {
    const encoded = args.at(-1)!;
    if (options.stdin === "piped") {
      assertEquals(args.slice(4, 8), ["-s", "A", "shell", "-T"]);
      assert(
        !args.includes("exec-in"),
        "sync must wait for shell-v2 remote completion",
      );
    }
    if (args.includes("exec-out") || args.includes("exec-in")) {
      assert(
        encoded.startsWith("eval "),
        "ADB CLI quotes exec arguments itself; do not double-quote",
      );
    }
    const base64 = /printf %s ([A-Za-z0-9+/=]+)/.exec(encoded)![1];
    const script = new TextDecoder().decode(decodeBase64(base64)).replaceAll(
      "/system/bin/",
      "/bin/",
    );
    scripts.push(script);
    const proc = defaultAdbCommandSpawner("/bin/sh", ["-c", script], options);
    return {
      ...proc,
      kill(signal) {
        kills.push(signal ?? "SIGTERM");
        proc.kill(signal);
      },
    };
  };
  return { spawn, scripts, kills };
}
async function tarBytes(
  root: string,
  name = "file",
  type = "file",
): Promise<Uint8Array> {
  const script = `import io,sys,tarfile
b=io.BytesIO()
with tarfile.open(fileobj=b,mode="w",format=tarfile.PAX_FORMAT) as t:
 i=tarfile.TarInfo(sys.argv[1]); i.size=3; i.mtime=1.5
 if sys.argv[2]=="link": i.type=tarfile.SYMTYPE; i.linkname="/etc"; i.size=0
 t.addfile(i,io.BytesIO(b"abc"))
sys.stdout.buffer.write(b.getvalue())
`;
  const out = await new Deno.Command("python3", {
    args: ["-c", script, name, type],
    env: { TMPDIR: root },
  }).output();
  assertEquals(out.code, 0);
  return out.stdout;
}

Deno.test("ADB shell helpers quote argv, restrict cwd/env and strip only exact trailers", () => {
  const cfg = validateAdbDeviceConfig({ serial: "A" });
  assertEquals(adbArgs(cfg, ["x"]), [
    "-H",
    "127.0.0.1",
    "-P",
    "5037",
    "-s",
    "A",
    "x",
  ]);
  assertEquals(quoteAdbShell("a'b"), "'a'\\''b'");
  assertThrows(() => quoteAdbShell("a\0b"));
  const script = buildAdbExecScript(cfg, {
    argv: ["echo", "$(id)"],
    env: { X: "a'b" },
  }, "abc");
  assert(script.includes("'$(id)'"));
  assert(script.includes("OTK-EXIT:abc"));
  assert(script.endsWith("exit 0\n"));
  assert(encodeAdbScript(script).includes("base64 -d"));
  assert(adbWorkspaceGuard(cfg, cfg.workspace).includes("realpath"));
  assert(
    adbWorkspaceDirectory(cfg, cfg.workspace + "/a/b").includes(
      'test ! -L "$next"',
    ),
  );
  assert(buildAdbSyncScript(cfg, cfg.workspace, "job").includes("trap"));
  assertThrows(() => buildAdbExecScript(cfg, { argv: [] }, "a"));
  assertThrows(() =>
    buildAdbExecScript(cfg, { argv: ["x"], cwd: "../x" }, "a")
  );
  assertThrows(() =>
    buildAdbExecScript(cfg, { argv: ["x"], env: { "X;id": "x" } }, "a")
  );
  assertThrows(() =>
    buildAdbExecScript(cfg, { argv: ["x"], env: { TMPDIR: "/else" } }, "a")
  );
  const stripped = stripAdbExitTrailer(
    new TextEncoder().encode("err\nOTK-EXIT:abc:7:\n"),
    "abc",
  );
  assertEquals(new TextDecoder().decode(stripped.bytes), "err");
  assertEquals(stripped.code, 7);
  assertEquals(
    stripAdbExitTrailer(
      new TextEncoder().encode("\nOTK-EXIT:other:0:\n"),
      "abc",
    ).code,
    undefined,
  );
  assertEquals(
    stripAdbExitTrailer(
      new TextEncoder().encode("\nOTK-EXIT:abc:999:\n"),
      "abc",
    ).code,
    undefined,
  );
});

Deno.test("ADB provider exec streams exact stdout/stderr and remote exit; cancels child on abort", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const local = localAdb();
  const provider = createAdbDeviceProvider({ spawn: local.spawn });
  try {
    const target = record(root);
    const events = await Array.fromAsync(provider.exec(target, {
      argv: ["/bin/sh", "-c", 'printf "$X"; printf err >&2; exit 7'],
      env: { X: "a'b" },
    }));
    const stdout = events.filter((e) => e.t === "stdout").map((e) =>
      new TextDecoder().decode(decodeBase64(e.d))
    ).join("");
    const stderr = events.filter((e) => e.t === "stderr").map((e) =>
      new TextDecoder().decode(decodeBase64(e.d))
    ).join("");
    assertEquals(stdout, "a'b");
    assertEquals(stderr, "err");
    assertEquals(events.at(-1), { t: "exit", code: 7 });
    const abort = new AbortController();
    const child = defaultAdbCommandSpawner("/bin/sleep", ["60"], {
      stdin: "null",
    });
    const reader = child.stdout.getReader();
    const abortKills: Deno.Signal[] = [];
    const abortProvider = createAdbDeviceProvider({
      spawn: () => ({
        ...child,
        kill(signal = "SIGTERM") {
          abortKills.push(signal);
          child.kill(signal);
        },
        stdout: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode("ready"));
            child.status.then(() => c.close());
          },
        }),
      }),
    });
    const iterator = abortProvider.exec(target, {
      argv: ["unused"],
      signal: abort.signal,
    })[Symbol.asyncIterator]();
    assertEquals((await iterator.next()).value?.t, "stdout");
    abort.abort();
    assert(abortKills.includes("SIGTERM"));
    const rest = await Array.fromAsync({
      [Symbol.asyncIterator]: () => iterator,
    });
    assert(rest.some((e) => e.t === "error" && e.code === "cancelled"));
    await reader.cancel();
    reader.releaseLock();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ADB provider sync stages safe tar, enforces byte cap, rejects links/traversal and pulls SHA-256", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const local = localAdb();
  const provider = createAdbDeviceProvider({ spawn: local.spawn });
  try {
    const target = record(root), tar = await tarBytes(root);
    assertEquals(
      await provider.sync(target, { stream: bytesStream(tar), subdir: "src" }),
      { destination: root + "/src", bytes: tar.length },
    );
    assertEquals(await Deno.readTextFile(root + "/src/file"), "abc");
    assertEquals(
      (await Array.fromAsync(Deno.readDir(root))).filter((f) =>
        f.name.startsWith(".otk-sync-")
      ),
      [],
    );
    await assertRejects(() =>
      provider.sync(target, { stream: bytesStream(tar), maxBytes: 1 })
    );
    for (
      const [path, type] of [["../escape", "file"], ["/absolute", "file"], [
        "link",
        "link",
      ]]
    ) {
      const bad = await tarBytes(root, path, type);
      await assertRejects(() =>
        new Response(bytesStream(bad).pipeThrough(validateAdbTar()))
          .arrayBuffer()
      );
    }
    const pull = await Array.fromAsync(
      provider.pull(target, { path: "src/file" }),
    );
    assertEquals(
      (await Array.fromAsync(provider.pull(target, { path: "missing-file" })))
        .at(-1),
      { t: "error", message: "ADB pull failed" },
      "raw exec-out exits zero even when remote cat fails; its nonce trailer is authoritative",
    );
    assertEquals(pull, [{ t: "data", d: "YWJj" }, {
      t: "end",
      sha256:
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      size: 3,
    }]);
    await assertRejects(() =>
      Array.fromAsync(provider.pull(target, { path: "../escape" }))
    );
    await Deno.symlink("/etc", root + "/outside");
    assert(
      (await Array.fromAsync(provider.pull(target, { path: "outside/passwd" })))
        .every((e) => e.t !== "data"),
    );
    await assertRejects(() =>
      provider.sync(target, { stream: bytesStream(tar), subdir: "outside" })
    );
    const outside = await Deno.makeTempDir({ prefix: "adb-out-" });
    try {
      await Deno.symlink(outside, root + "/escape");
      await assertRejects(() =>
        provider.sync(target, {
          stream: bytesStream(tar),
          subdir: "escape/new",
        })
      );
      await assertRejects(
        () => Deno.stat(outside + "/new"),
        Deno.errors.NotFound,
      );
      await Deno.symlink(outside, root + "/tmp");
      const exec = await Array.fromAsync(
        provider.exec(target, { argv: ["true"] }),
      );
      assertEquals(exec.at(-1), { t: "exit", code: 1 });
      assertEquals(await Array.fromAsync(Deno.readDir(outside)), []);
    } finally {
      await Deno.remove(outside, { recursive: true });
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("ADB provider status classifies device lifecycle and process helpers drain/abort", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  try {
    for (
      const [state, expected] of [
        ["device", "running"],
        ["offline", "stopped"],
        ["unauthorized", "error"],
        ["recovery", "error"],
        ["sideload", "error"],
        ["", "stopped"],
      ]
    ) {
      const provider = createAdbDeviceProvider({
        spawn: () =>
          defaultAdbCommandSpawner(
            "/bin/printf",
            [state ? `A ${state}\n` : ""],
            { stdin: "null" },
          ),
      });
      assertEquals((await provider.status(record(root))).state, expected);
      assertEquals(provider.publicConfig(record(root).config).serial, "A");
      assertEquals(provider.workspaceOf(record(root).config), root);
      assertEquals(
        (await provider.validateConfig(record(root).config)).serial,
        "A",
      );
      assertThrows(() =>
        provider.validateConfig(record(root).config, { mode: "pool" })
      );
    }
    const proc = defaultAdbCommandSpawner("/bin/printf", ["abcdef"], {
      stdin: "null",
    });
    const unbind = bindAdbAbort(proc);
    assertEquals(await boundedAdbText(proc.stdout, 3), "abc");
    await boundedAdbText(proc.stderr);
    await stopAdbProcess(proc);
    unbind();
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("sync cannot complete before the same shell-v2 process reports its remote exit status", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  const status = Promise.withResolvers<{ code: number }>();
  const stdinClosed = Promise.withResolvers<void>();
  const spawn: AdbCommandSpawner = (_binary, args, options) => {
    assertEquals(options.stdin, "piped");
    assertEquals(args.slice(6, 8), ["shell", "-T"]);
    assert(args.at(-1)!.startsWith("eval "));
    return {
      stdin: new WritableStream({
        close() {
          stdinClosed.resolve();
        },
      }),
      stdout: bytesStream(new Uint8Array()),
      stderr: bytesStream(new Uint8Array()),
      status: status.promise,
      kill() {},
    };
  };
  try {
    const provider = createAdbDeviceProvider({ spawn });
    let settled = false;
    const sync = provider.sync(record(root), {
      stream: bytesStream(await tarBytes(root)),
    })
      .finally(() => {
        settled = true;
      });
    const rejected = assertRejects(() => sync, Error, "ADB sync failed");
    await stdinClosed.promise;
    assertEquals(
      settled,
      false,
      "stdin EOF is not remote publication completion",
    );
    status.resolve({ code: 7 });
    await rejected;
  } finally {
    status.resolve({ code: 7 });
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("pull strips fragmented binary completion trailers before data publication and SHA-256", async () => {
  const bytes = Uint8Array.from({ length: 1024 }, (_, i) => i % 256);
  for (const completion of ["ok", "missing", "nonzero"]) {
    const spawn: AdbCommandSpawner = (_binary, args) => {
      assertEquals(args[6], "exec-out");
      assert(args.at(-1)!.startsWith("eval "));
      const encoded = /printf %s ([A-Za-z0-9+/=]+)/.exec(args.at(-1)!)![1];
      const script = new TextDecoder().decode(decodeBase64(encoded));
      const nonce = /OTK-EXIT:([a-f0-9]{32}):/.exec(script)![1];
      const trailer = completion === "missing"
        ? new Uint8Array()
        : new TextEncoder().encode(
          `\nOTK-EXIT:${nonce}:${completion === "ok" ? 0 : 7}:\n`,
        );
      const wire = new Uint8Array(bytes.length + trailer.length);
      wire.set(bytes);
      wire.set(trailer, bytes.length);
      return {
        stdout: new ReadableStream({
          start(c) {
            for (const byte of wire) c.enqueue(new Uint8Array([byte]));
            c.close();
          },
        }),
        stderr: bytesStream(new Uint8Array()),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    };
    const events = await Array.fromAsync(
      createAdbDeviceProvider({ spawn }).pull(
        record("/data/local/tmp/otk-work"),
        { path: "file" },
      ),
    );
    if (completion === "ok") {
      const output = events.filter((e) => e.t === "data").flatMap((e) =>
        Array.from(decodeBase64(e.d))
      );
      assertEquals(new Uint8Array(output), bytes);
      assertEquals(events.at(-1), {
        t: "end",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
      });
    } else {
      assertEquals(events.at(-1), { t: "error", message: "ADB pull failed" });
      assert(!events.some((e) => e.t === "end"));
    }
  }
});
