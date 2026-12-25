// SPDX-License-Identifier: LGPL-3.0-only
import { assert } from "@std/assert";
import { localPlace } from "./place.ts";

/** A home of its own for the real `claude` on PATH, set up for the scripted
 * model server with a dummy key. */
export async function realPlace(
  modelURL: string,
  settings: Record<string, unknown> = {},
) {
  const home = await Deno.makeTempDir({ prefix: "claude-home-" });
  const project = `${home}/project`, temporary = `${home}/tmp`;
  for (const path of [`${home}/.claude`, project, temporary]) {
    await Deno.mkdir(path);
  }
  await Deno.writeTextFile(
    `${home}/.claude/settings.json`,
    JSON.stringify({
      ...settings,
      env: {
        ANTHROPIC_BASE_URL: modelURL,
        ANTHROPIC_API_KEY: "dummy",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      },
    }),
  );
  const place = localPlace({
    HOME: home,
    PATH: Deno.env.get("PATH")!,
    TMPDIR: temporary,
    CLAUDE_CODE_TMPDIR: temporary,
  });
  const { path } = await place.process.which({ name: "claude" });
  assert(path, "claude is not on PATH");
  /** Claude Code without OTK, as a person runs it in the container. */
  async function plainClaude(...args: string[]) {
    const { success, stdout, stderr } = await new Deno.Command(path!, {
      args,
      cwd: project,
      env: place.placeEnv,
      clearEnv: true,
      stdin: "null",
    }).output();
    const decoder = new TextDecoder();
    assert(success, decoder.decode(stderr) + decoder.decode(stdout));
    return decoder.decode(stdout);
  }
  return {
    ...place,
    plainClaude,
    home,
    project,
    executable: path,
    [Symbol.asyncDispose]: () => Deno.remove(home, { recursive: true }),
  };
}
