// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { checkClaude, registration } from "../registration.ts";
import { call, environment } from "./fixture.ts";
import { localPlace } from "./place.ts";

Deno.test("a container without claude says so", async () => {
  const home = await Deno.makeTempDir();
  try {
    const check = (path: string) =>
      checkClaude({
        environment: environment(
          localPlace({ HOME: home, PATH: path }).process,
        ),
        settings: {},
      }, call());
    assertEquals(await check(`/usr/bin:/bin`), {
      state: "missing",
      text: "claude is not installed here.",
    });
    await Deno.writeTextFile(`${home}/claude`, "#!/bin/sh\n", { mode: 0o755 });
    assertEquals(await check(`${home}:/usr/bin:/bin`), { state: "present" });
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("the registration names Claude Code and its session code", () => {
  assertEquals([registration.kind, registration.displayName], [
    "claude-agent-sdk",
    "Claude Code",
  ]);
  assertEquals(registration.sessionCodes, { mint: "clav1", accept: ["clav1"] });
});
