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
