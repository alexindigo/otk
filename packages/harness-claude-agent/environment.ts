// SPDX-License-Identifier: LGPL-3.0-only

/** Set by a Claude Code process for the programs it starts. A container that
 * was itself started from Claude Code must not make this one act as part of
 * that session. */
export const parentSessionMarkers = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
] as const;

/** Split the SDK's environment into what to set and what must not be inherited. */
export function childEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): { env: Record<string, string>; unset: string[] } {
  const set: Record<string, string> = {};
  const unset = new Set<string>(parentSessionMarkers);
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) unset.add(name);
    else {
      set[name] = value;
      unset.delete(name);
    }
  }
  return { env: set, unset: [...unset] };
}
