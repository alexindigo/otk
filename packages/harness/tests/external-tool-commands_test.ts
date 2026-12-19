// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  agyEvidence,
  claudeEvidence,
  externalToolCommands,
} from "../external-tool-commands.ts";
import {
  isHttpsUrl,
  recognizeGoogleOAuthSignIn,
} from "../sign-in-recognizer.ts";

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
    for (
      const url of [
        `https://${program}.ai/oauth/authorize?code=true`,
        `https://${program}.com/cai/oauth/authorize?code=true`,
        `https://platform.${program}.com/oauth/authorize?code=true`,
        "https://sso.example.org/oauth/authorize",
      ]
    ) {
      assertEquals(isHttpsUrl(url), true, url);
      assertEquals(
        native.recognize?.(`Visit: ${url}\nPaste code here if prompted > `, []),
        { kind: "ready", url, inputKind: "code" },
      );
    }
    const wrapped = [
      `If the browser didn't open, visit: https://${program}`,
      ".com/cai/oauth/authorize?code=true&client_id=9d1c",
      `de&redirect_uri=https%3A%2F%2Fplatform.${program}.com`,
      "%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api",
      "_key&code_challenge=swICZWh9wolW&state=riwq0FwUfQ",
      "Paste code here if prompted >",
    ].join("\n");
    assertEquals(native.recognize?.(wrapped, []), {
      kind: "ready",
      inputKind: "code",
      url:
        `https://${program}.com/cai/oauth/authorize?code=true&client_id=9d1cde` +
        `&redirect_uri=https%3A%2F%2Fplatform.${program}.com%2Foauth%2Fcode%2Fcallback` +
        "&scope=org%3Acreate_api_key&code_challenge=swICZWh9wolW&state=riwq0FwUfQ",
    });
    assertEquals(
      native.recognize?.(
        "Visit: http://idp.example.org/\nPaste code here >",
        [],
      ),
      { kind: "starting" },
    );
    assertEquals(profile.launch?.()?.argv, ["fixture", "login", "/isolated"]);
    assertEquals(profile.recognize, recognizeGoogleOAuthSignIn);
    for (
      const url of [
        "https://accounts.google.com/o/oauth2/auth",
        "https://idp.example.org/sso/authorize",
      ]
    ) {
      assertEquals(
        profile.recognize?.(
          `Sign in at: ${url}\nManually copy the URL you get redirected to:`,
          [],
        ),
        { kind: "ready", url, inputKind: "callback-url" },
      );
    }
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
