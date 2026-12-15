// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { fakeAcp } from "../docker/fake-acp.ts";

const scenarios = [
  {
    prompt: "ACP fixture: stream and return",
    chunks: ["ACP first streamed line\n", "ACP final streamed tail"],
    disconnects: false,
  },
  {
    prompt: "ACP fixture: disconnect after prefix",
    chunks: ["ACP first streamed line\nACP unfinished disconnect tail"],
    disconnects: true,
  },
];

for (const scenario of scenarios) {
  Deno.test(scenario.prompt, async function testScriptedReply() {
    const home = await Deno.makeTempDir();
    try {
      const sessionId = "transcript-fixture";
      await Deno.writeTextFile(
        join(home, ".otk-acp-test-sessions.json"),
        JSON.stringify({ [sessionId]: { sessionId, cwd: home } }),
      );
      await Deno.writeTextFile(join(home, ".otk-acp-transcript-release"), "");

      const exchange = async function exchange(method: string, params: object) {
        const peer = new Deno.Command("python3", {
          args: ["-c", fakeAcp, "acp"],
          env: { HOME: home },
          stdin: "piped",
          stdout: "piped",
          stderr: "piped",
        }).spawn();
        const input = peer.stdin.getWriter();
        await input.write(new TextEncoder().encode(
          JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) + "\n",
        ));
        await input.close();
        const { success, stdout, stderr } = await peer.output();
        assertEquals(success, true, new TextDecoder().decode(stderr));
        return new TextDecoder().decode(stdout).trim().split("\n").map(
          function frame(line) {
            return JSON.parse(line);
          },
        );
      };

      const frames = await exchange("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: scenario.prompt }],
      });
      const replies = frames.filter(function response(frame) {
        return frame.id === 1;
      });
      assertEquals(replies.length, scenario.disconnects ? 0 : 1);
      if (!scenario.disconnects) {
        assertEquals(frames.at(-1).result, { stopReason: "end_turn" });
      }
      assertEquals(
        frames.flatMap(function text(frame) {
          return frame.params ? [frame.params.update.content.text] : [];
        }),
        scenario.chunks,
      );
      const reopened = await exchange("session/load", { sessionId });
      assertEquals(
        reopened.slice(0, -1).map(function text(frame) {
          return frame.params.update.content.text;
        }),
        [scenario.prompt, ...scenario.chunks],
      );
    } finally {
      await Deno.remove(home, { recursive: true });
    }
  });
}
