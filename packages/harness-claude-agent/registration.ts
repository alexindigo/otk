// SPDX-License-Identifier: LGPL-3.0-only
import type {
  Adapter,
  Call,
  CheckInput,
  CheckResult,
  Context,
  Registration,
} from "@otk/contract";
import { ClaudeAdapter } from "./adapter.ts";

export async function checkClaude(
  { environment }: CheckInput,
  call: Call,
): Promise<CheckResult> {
  const { process } = environment.facets;
  if (!process) return { state: "unknown" };
  const { path } = await process.which({ name: "claude" }, call);
  return path
    ? { state: "present" }
    : { state: "missing", text: "claude is not installed here." };
}

export const registration = {
  core: 1,
  kind: "claude-agent-sdk",
  displayName: "Claude Code",
  description: "Runs Claude Code in containers where it is installed.",
  sessionCodes: { mint: "clav1", accept: ["clav1"] },
  check: checkClaude,
  create: function create(context: Context): Adapter {
    return new ClaudeAdapter(context);
  },
} satisfies Registration;
