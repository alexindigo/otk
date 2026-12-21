// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertFalse } from "@std/assert";

const source = (path: string) =>
  Deno.readTextFile(new URL(`../../${path}`, import.meta.url));

Deno.test("send presentation is projected by the ledger view, not reconstructed by composer and transcript consumers", async () => {
  const [submit, shell, message, session, slash, command, skill, feedback] =
    await Promise.all([
      "packages/client/session-submission.ts",
      "packages/ui/shell/Shell.tsx",
      "packages/ui/components/Message.tsx",
      "packages/ui/components/SessionView.tsx",
      "packages/ui/features/prompt/slash.ts",
      "packages/ui/features/prompt/shell.ts",
      "packages/ui/features/prompt/skills.tsx",
      "packages/client/failure-features.ts",
    ].map(source));
  for (
    const consumer of [submit, shell, message, session, slash, command, skill]
  ) {
    assertFalse(
      /requireCommittedSend|send\?\.feedback|send\?\.retry|send\.observation/
        .test(consumer),
    );
  }
  assert(/presentation:\s*"delivery-result"/.test(submit));
  assert(/if \(state\.presentation === "delivery"\) return;/.test(feedback));
  assert(/prompt=\{sessionPorts\s*\?\.ledger\}/.test(session));
});
