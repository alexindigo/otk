// SPDX-License-Identifier: LGPL-3.0-only

export async function hostClaudeStatus(
  signal: AbortSignal,
  command: typeof Deno.Command = Deno.Command,
) {
  try {
    const output = await new command("claude", {
      args: ["auth", "status"],
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal,
    }).output();
    return {
      code: output.code,
      stdout: new TextDecoder().decode(output.stdout),
    };
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) return { code: 127, stdout: "" };
    throw cause;
  }
}
