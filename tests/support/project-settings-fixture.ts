// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";

/** Native location discovery must see the final repository and rules on its first read. */
export async function prepareProjectSettings(
  directory: string,
  kind: "opencode-v1" | "opencode-v2-server",
): Promise<void> {
  const git = await new Deno.Command("git", {
    args: [
      "-C",
      directory,
      "-c",
      "user.name=OTK Fixture",
      "-c",
      "user.email=fixture@otk.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Project settings fixture",
    ],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!git.success) throw new Error(new TextDecoder().decode(git.stderr));

  const rules = {
    "*": "ask",
    "printf native-block*": "deny",
    "printf native-allow*": "allow",
  };
  await Deno.writeTextFile(
    join(directory, "opencode.json"),
    JSON.stringify(
      kind === "opencode-v2-server"
        ? {
          permissions: Object.entries(rules).map(([resource, effect]) => ({
            action: "shell",
            resource,
            effect,
          })),
        }
        : { permission: { bash: rules } },
    ),
  );
}
