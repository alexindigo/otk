// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  agyEvidence,
  claudeEvidence,
  externalToolCommands,
} from "../external-tool-commands.ts";
import { recognizeGoogleOAuthSignIn } from "../sign-in-recognizer.ts";

Deno.test("external tool status rejects ambiguous or failed results", () => {
  const result = (code: number, stdout: string) => ({
    code,
    stdout,
    stderr: "",
  });
  assertEquals(agyEvidence(result(0, "signed-out\n")), "signed-out");
  assertEquals(agyEvidence(result(0, "signed-in\n")), "signed-in");
  assertEquals(agyEvidence(result(1, "signed-in\n")), "unavailable");
  assertEquals(agyEvidence(result(0, "not a status\n")), "unavailable");
  assertEquals(claudeEvidence(result(1, '{"loggedIn":false}')), "signed-out");
  assertEquals(claudeEvidence(result(0, '{"loggedIn":true}')), "signed-in");
  assertEquals(
    claudeEvidence(result(125, '{"loggedIn":false}')),
    "unavailable",
  );
});

for (const scope of ["host", "container"] as const) {
  Deno.test(`external registrations choose their own commands and home on ${scope}`, async () => {
    const program = "claude";
    const signal = new AbortController().signal;
    const calls: string[][] = [];
    let code = 0;
    const [native, profile] = externalToolCommands(
      "/isolated",
      scope,
      (argv, active) => {
        assertEquals(active, signal);
        calls.push([...argv]);
        return Promise.resolve({ code, stdout: "private", stderr: "private" });
      },
      (argv) => ({ argv, cwd: "/isolated" }),
      (action, home) => ["fixture", action, home],
    );
    await native.probe(signal);
    await profile.probe(signal);
    assertEquals(native.launch?.()?.argv, [
      program,
      "auth",
      "login",
      "--claudeai",
    ]);
    assertEquals(
      native.recognize?.(
        `https://${program}.ai/oauth/authorize?code=true\nPaste code here if prompted > `,
        [],
      ),
      {
        kind: "ready",
        url: `https://${program}.ai/oauth/authorize?code=true`,
        inputKind: "code",
      },
    );
    assertEquals(profile.launch?.()?.argv, ["fixture", "login", "/isolated"]);
    assertEquals(profile.recognize, recognizeGoogleOAuthSignIn);
    await native.signOut!(signal);
    await profile.signOut!(signal);
    assertEquals(calls, [
      [program, "auth", "status"],
      ["fixture", "probe", "/isolated"],
      [program, "auth", "logout"],
      ["fixture", "logout", "/isolated"],
    ]);
    code = 1;
    await assertRejects(
      () => native.signOut!(signal),
      Error,
      `Could not sign out of ${native.name}.`,
    );
    await assertRejects(
      () => profile.signOut!(signal),
      Error,
      "Could not sign out of Antigravity.",
    );
  });
}
