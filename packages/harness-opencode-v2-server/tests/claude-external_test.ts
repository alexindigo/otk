// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  claudeExternalSource,
  isClaudeExternal,
  parseClaudeAuthStatus,
} from "../claude-external.ts";

Deno.test("Claude status requires valid JSON and a corroborating exit code", () => {
  assertEquals(parseClaudeAuthStatus(0, '{"loggedIn":true}'), "signed-in");
  assertEquals(
    parseClaudeAuthStatus(1, '{"loggedIn":false}'),
    "sign-in-needed",
  );
  assertEquals(
    parseClaudeAuthStatus(0, '{"loggedIn":false}'),
    "sign-in-needed",
  );
  assertEquals(parseClaudeAuthStatus(1, '{"loggedIn":true}'), "unavailable");
  assertEquals(parseClaudeAuthStatus(0, '{"loggedIn":"true"}'), "unavailable");
  assertEquals(parseClaudeAuthStatus(0, "logged in"), "unavailable");
  assertEquals(parseClaudeAuthStatus(127, ""), "unavailable");
  assertEquals(isClaudeExternal("claude-agent", "claude-login"), true);
  assertEquals(isClaudeExternal("another", "claude-login"), false);
});

Deno.test("Claude source maps host absence and container sign-in without output", async () => {
  assertEquals(
    await claudeExternalSource({
      status: () => Promise.resolve({ code: 127, stdout: "fixture-only" }),
    }),
    {
      description: "Uses Claude Code on this machine",
      state: "unavailable",
      reason:
        "Claude Code was not found on PATH. Install it to use this method.",
    },
  );
  assertEquals(
    await claudeExternalSource({
      home: "/private",
      status: () => Promise.resolve({ code: 1, stdout: '{"loggedIn":false}' }),
      signIn: () => ({ cwd: "/private", argv: ["fixture"] }),
    }),
    {
      description: "Uses Claude Code's own sign-in in this container",
      state: "sign-in-needed",
      signIn: true,
    },
  );
});
