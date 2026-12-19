// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  agyEvidence,
  claudeEvidence,
  externalToolCommands,
} from "../external-tool-commands.ts";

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

Deno.test("account identity comes only from confirmed tool probe fields", async () => {
  const result = (code: number, value: unknown) => ({
    code,
    stdout: JSON.stringify(value),
    stderr: "private",
  });
  const email = "user@example.test";
  const status = {
    loggedIn: true,
    email: ` ${email} `,
    orgName: " Team ",
    planTier: " Pro ",
    subscriptionType: "Fallback",
    access: "private",
  };
  let output = result(0, status);
  const [native, profile] = externalToolCommands(
    "/isolated",
    "container",
    () => Promise.resolve(output),
    () => undefined,
    (action, home) => ["fixture", action, home],
  );
  const signal = new AbortController().signal;
  assertEquals(await native.probe(signal), {
    state: "signed-in",
    account: { email, plan: "Pro", org: "Team" },
  });
  output = result(0, { ...status, planTier: null });
  assertEquals(await native.probe(signal), {
    state: "signed-in",
    account: { email, plan: "Fallback", org: "Team" },
  });
  output = result(1, status);
  assertEquals(await native.probe(signal), { state: "unavailable" });
  const structured = { state: "signed-in", email, token: "private" };
  output = result(0, structured);
  assertEquals(await profile.probe(signal), {
    state: "signed-in",
    account: { email },
  });
  output = result(1, structured);
  assertEquals(await profile.probe(signal), { state: "unavailable" });
  output = { code: 0, stdout: " {", stderr: "" };
  assertEquals(await profile.probe(signal), {
    state: "unavailable",
  });
});

Deno.test("external registrations choose their own commands and home", async () => {
  const probes: string[][] = [];
  const tools = externalToolCommands(
    "/isolated",
    "container",
    (argv) => {
      probes.push([...argv]);
      return Promise.resolve({ code: 127, stdout: "", stderr: "" });
    },
    (argv) => ({ argv, cwd: "/isolated" }),
    function credentialCommand(
      action,
      home,
    ) {
      return ["fixture", action, home];
    },
  );
  await Promise.all(
    tools.map((tool) => tool.probe(new AbortController().signal)),
  );
  assertEquals(probes[0], ["claude", "auth", "status"]);
  assertEquals(probes[1].slice(-2), ["probe", "/isolated"]);
  assertEquals(tools[0].launch?.()?.argv, [
    "claude",
    "auth",
    "login",
    "--claudeai",
  ]);
  assertEquals(tools[1].launch?.()?.argv.slice(-2), ["login", "/isolated"]);
});
