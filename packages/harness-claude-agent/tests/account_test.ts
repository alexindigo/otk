// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { readSignIn, signInState } from "../account.ts";
import { localPlace } from "./place.ts";

Deno.test("only a real reply proves a sign-in", () => {
  const reply = (model: string, error?: string) =>
    signInState({ type: "assistant", message: { model }, error });
  assertEquals(reply("claude-x"), true);
  assertEquals(reply("<synthetic>", "authentication_failed"), false);
  assertEquals(reply("<synthetic>", "overloaded"), undefined);
  assertEquals(reply("<synthetic>"), undefined);
  assertEquals(signInState({ type: "result" }), undefined);
});

Deno.test("Claude Code is asked for its sign-in; no answer is no verdict", async () => {
  const { process } = localPlace({ HOME: "/", PATH: "/usr/bin:/bin" });
  const { signal } = new AbortController();
  const home = await Deno.makeTempDir();
  try {
    const read = async (output: string) => {
      const path = `${home}/claude`;
      await Deno.writeTextFile(path, `#!/bin/sh\necho '${output}'\nexit 1\n`, {
        mode: 0o755,
      });
      return await readSignIn(process, path, signal);
    };
    assertEquals(await read('{"loggedIn": false}'), false);
    assertEquals(await read('{"loggedIn": true}'), true);
    assertEquals(await read("unknown command"), undefined);
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});
