// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { launchOptions } from "../sdk.ts";
import type { PlaceChild } from "../spawn.ts";
import { assertNothingForeign, foreignEnvironment } from "./foreign-env.ts";
import { localPlace } from "./place.ts";

// The same check through the SDK itself is in real-claude.ts.
Deno.test("the child gets the place's environment and nothing from OTK's own", async () => {
  using _foreign = foreignEnvironment();
  const home = await Deno.makeTempDir();
  const lifetime = new AbortController();
  try {
    const place = localPlace({
      HOME: home,
      PATH: "/usr/bin:/bin",
      PLACE: "yes",
      CLAUDECODE: "1",
    });
    let child: PlaceChild | undefined;
    const options = launchOptions({
      process: place.process,
      executable: "/bin/sh",
      lifetime: lifetime.signal,
      spawned: (value) => child = value,
    });
    // An absent env would make the SDK pass on this process's environment.
    assertEquals(options.env, {});
    options.spawnClaudeCodeProcess({
      command: options.pathToClaudeCodeExecutable,
      args: ["-c", 'env > "$HOME/seen"; exit 3'],
      env: { ...options.env, SDK: "set" },
      signal: lifetime.signal,
    });
    await child?.ended;
    assertEquals(child?.exitCode, 3);
    const seen = await Deno.readTextFile(`${home}/seen`);
    assert(seen.includes("PLACE=yes\n"));
    assert(seen.includes("SDK=set\n"));
    assert(!seen.includes("CLAUDECODE"));
    assertNothingForeign(seen);
  } finally {
    lifetime.abort();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("the SDK is only ever imported on demand", async () => {
  const root = new URL("../", import.meta.url);
  for await (const { name } of Deno.readDir(root)) {
    if (!name.endsWith(".ts")) continue;
    const source = await Deno.readTextFile(new URL(name, root));
    for (
      const statement of source.matchAll(
        /^(?:import|export)\b[^;]*?from "@anthropic-ai\/[^"]*"/gm,
      )
    ) {
      assert(statement[0].startsWith("import type "), `${name} loads the SDK`);
    }
  }
});
