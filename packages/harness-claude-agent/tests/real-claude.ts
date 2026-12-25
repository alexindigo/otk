// SPDX-License-Identifier: LGPL-3.0-only
/** Runs against the real `claude` on PATH with a scripted model server and no
 * login. Start it by path; CI has no `claude`. */
import { assert, assertEquals } from "@std/assert";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { launchOptions, loadSdk } from "../sdk.ts";
import type { PlaceChild } from "../spawn.ts";
import { assertNothingForeign, foreignEnvironment } from "./foreign-env.ts";
import { lastText, lastToolResult, modelServer } from "./model-server.ts";
import { localPlace } from "./place.ts";

async function realPlace(modelURL: string) {
  const home = await Deno.makeTempDir({ prefix: "claude-home-" });
  const project = `${home}/project`, temporary = `${home}/tmp`;
  for (const path of [`${home}/.claude`, project, temporary]) {
    await Deno.mkdir(path);
  }
  await Deno.writeTextFile(
    `${home}/.claude/settings.json`,
    JSON.stringify({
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
  return {
    ...place,
    home,
    project,
    executable: path,
    [Symbol.asyncDispose]: () => Deno.remove(home, { recursive: true }),
  };
}

Deno.test("a prompt runs an approved command in the place and ends cleanly", async () => {
  using _foreign = foreignEnvironment();
  await using model = modelServer((request) => {
    if (lastToolResult(request)) {
      return { blocks: [{ type: "text", text: "Finished." }] };
    }
    assert(lastText(request).includes("start the work"));
    return {
      blocks: [{
        type: "tool_use",
        name: "Bash",
        input: { command: "env > seen && touch made", description: "Work" },
      }],
    };
  });
  await using place = await realPlace(model.url);
  const lifetime = new AbortController(), done = Promise.withResolvers<void>();
  const uuid = crypto.randomUUID(), asked: string[] = [];
  let child: PlaceChild | undefined, text = "";
  async function* input(): AsyncGenerator<SDKUserMessage> {
    yield {
      type: "user",
      message: { role: "user", content: "start the work" },
      parent_tool_use_id: null,
      uuid,
    };
    await done.promise;
  }
  const { query } = await loadSdk();
  try {
    for await (
      const message of query({
        prompt: input(),
        options: {
          ...launchOptions({
            process: place.process,
            executable: place.executable,
            lifetime: lifetime.signal,
            spawned: (value) => child = value,
          }),
          cwd: place.project,
          canUseTool: (name, value) => {
            asked.push(name);
            return Promise.resolve({ behavior: "allow", updatedInput: value });
          },
        },
      })
    ) {
      if (message.type === "result") {
        assertEquals(message.subtype, "success");
        if (message.subtype === "success") text = message.result;
        done.resolve();
      }
    }
    await child?.ended;
  } finally {
    done.resolve();
    lifetime.abort();
  }
  assertEquals([child?.exitCode, child?.signalCode], [0, null]);
  assertEquals(asked, ["Bash"]);
  assertEquals(text, "Finished.");
  await Deno.stat(`${place.project}/made`);
  assertNothingForeign(await Deno.readTextFile(`${place.project}/seen`));
});
