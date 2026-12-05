// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  terminalGroup,
  terminalInScope,
  terminalOwner,
  terminalRunning,
} from "../../../../core/terminals/ownership.ts";
import { process } from "./fixture.ts";

Deno.test("terminal ownership has one strict versioned checkout/session codec", () => {
  const owner = {
    dir: "/workspace/with spaces/日本語",
    session: "tstv1-owner",
  };
  const encoded = terminalGroup(owner);
  assertEquals(terminalOwner(encoded), owner);
  for (
    const group of [
      "tstv1-owner",
      "otk2:" + encoded.slice(5),
      "otk1:!",
      encoded + "=",
      "otk1:e30",
    ]
  ) {
    assertEquals(terminalOwner(group), undefined);
  }
  assertThrows(() =>
    terminalGroup({ dir: "relative", session: owner.session })
  );
  assertThrows(() => terminalGroup({ ...owner, session: "unqualified" }));
});

Deno.test("legacy terminal groups never acquire a successor's instance", () => {
  const legacy = { dir: "/workspace", session: "tstv1-owner" };
  const container = { ...legacy, target: "container" as const };
  const scope = { directory: legacy.dir, instance: "p-successor" };
  assertEquals(
    terminalInScope(terminalOwner(terminalGroup(legacy)), scope),
    true,
  );
  const unqualified = terminalOwner(terminalGroup(container));
  assertEquals(unqualified?.instance, undefined);
  assertEquals(terminalInScope(unqualified, scope), false);
  assertEquals(
    terminalInScope(unqualified, { ...scope, instance: "other" }),
    true,
  );
  assertEquals(
    terminalInScope(unqualified, { ...scope, instance: "host" }),
    false,
  );
  const qualified = terminalOwner(
    terminalGroup({ ...container, instance: scope.instance }),
  );
  assertEquals(qualified?.instance, scope.instance);
  assertEquals(terminalInScope(qualified, scope), true);
  assertEquals(
    terminalInScope(qualified, { ...scope, directory: "/different" }),
    false,
  );
});

Deno.test("running means a positive foreground name other than the shell, never PTY liveness", () => {
  assertEquals(terminalRunning(process()), true);
  assertEquals(terminalRunning(process("bash")), false);
  assertEquals(terminalRunning(process("-bash")), false);
  assertEquals(terminalRunning(process(null)), false);
  assertEquals(
    terminalRunning({
      ...process(),
      lifecycle: { status: "exited", exit_code: 0 },
    }),
    false,
  );
  assertEquals(
    terminalRunning({
      ...process(),
      lifecycle: { status: "failed", message: "spawn" },
    }),
    false,
  );
  assertEquals(terminalRunning({ ...process(), mode: "pipe" }), false);
  assertEquals(
    terminalRunning({
      ...process("long-shell-name"),
      command: ["/bin/long-shell-name-extra"],
    }),
    false,
  );
});
