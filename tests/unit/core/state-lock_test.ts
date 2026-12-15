// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { nativeAdapterEnv } from "../../support/config.ts";
import { nativeCommand } from "../../support/native-environment.ts";
import { bounded, resources, tempDir, test } from "../../support/resources.ts";

test("the OTK process refuses the same state and its lock is released after a crash", async () => {
  const root = await tempDir("state-lock-");
  const state = join(root, "state");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let requests = 0;
  const native = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async function probe() {
      if (++requests === 1) {
        entered.resolve();
        await release.promise;
      }
      return new Response(null, { status: 401 });
    },
  );
  resources().defer("native probe", async () => {
    release.resolve();
    await native.shutdown();
  });

  function launch(): Deno.ChildProcess {
    const child = nativeCommand(Deno.execPath(), {
      args: [
        "run",
        "-A",
        fromFileUrl(new URL("../../../main.ts", import.meta.url)),
      ],
      env: {
        ...nativeAdapterEnv,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_STATE_HOME: join(root, "xdg-state"),
        DENO_DIR: Deno.env.get("DENO_DIR") ?? join(root, "deno-cache"),
        TMPDIR: Deno.env.get("TMPDIR")!,
        OTK_STATE_PATH: state,
        OTK_HARNESS_URL: `http://127.0.0.1:${native.addr.port}`,
      },
      stdout: "null",
      stderr: "piped",
    }).spawn();
    let exited = false;
    const status = child.status.then(function noteExit() {
      exited = true;
    });
    resources().defer("OTK process", async () => {
      if (!exited) child.kill("SIGKILL");
      await status;
    });
    return child;
  }

  const first = launch();
  const firstOutput = first.output();
  await bounded(
    "first startup reached the native probe",
    entered.promise,
    15_000,
  );
  first.kill("SIGSTOP");
  const refused = await bounded(
    "competing OTK exited",
    launch().output(),
    15_000,
  );
  assertEquals(refused.code, 1);
  assertStringIncludes(
    new TextDecoder().decode(refused.stderr),
    `Another OTK is already using ${state}`,
  );
  assertEquals(requests, 1);

  first.kill("SIGKILL");
  assertEquals((await firstOutput).signal, "SIGKILL");
  release.resolve();
  await bounded("OTK restarts past the lock", launch().output(), 15_000);
  assertEquals(requests, 2);
});
