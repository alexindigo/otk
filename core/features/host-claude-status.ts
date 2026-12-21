// SPDX-License-Identifier: LGPL-3.0-only
import {
  type CredentialCommand,
  externalToolCommands,
  type ExternalToolRegistration,
  ExternalToolSignIns,
} from "@otk/harness";

export function placeToolSignIns(
  tools: readonly ExternalToolRegistration[] | undefined,
  generation: () => unknown,
  changed: () => void,
): ExternalToolSignIns | undefined {
  return tools && new ExternalToolSignIns(tools, generation, changed);
}

export function hostExternalTools(credentialCommand: CredentialCommand) {
  const home = Deno.env.get("HOME");
  if (!home?.startsWith("/")) return undefined;
  return externalToolCommands(
    home,
    "host",
    hostToolStatus,
    (argv) => ({ argv, cwd: home }),
    credentialCommand,
  );
}

export async function hostClaudeStatus(
  signal: AbortSignal,
  command: typeof Deno.Command = Deno.Command,
) {
  const { code, stdout } = await hostToolStatus(
    ["claude", "auth", "status"],
    signal,
    command,
  );
  return { code, stdout };
}

async function hostToolStatus(
  [program, ...args]: readonly string[],
  signal: AbortSignal,
  command: typeof Deno.Command = Deno.Command,
) {
  try {
    const output = await new command(program, {
      args,
      stdin: "null",
      stdout: "piped",
      stderr: "null",
      signal,
    }).output();
    return {
      code: output.code,
      stdout: new TextDecoder().decode(output.stdout),
      stderr: "",
    };
  } catch (cause) {
    if (cause instanceof Deno.errors.NotFound) {
      return { code: 127, stdout: "", stderr: "" };
    }
    throw cause;
  }
}
