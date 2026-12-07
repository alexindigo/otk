// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { hostClaudeStatus } from "../../../core/features/host-claude-status.ts";

Deno.test("host Claude probe runs only auth status and reports a missing command", async () => {
  const signal = new AbortController().signal;
  class MissingCommand extends Deno.Command {
    constructor(command: string, options: Deno.CommandOptions) {
      super(command, options);
      assertEquals(command, "claude");
      assertEquals(options.args, ["auth", "status"]);
      assertEquals(options.stderr, "null");
    }
    override output(): Promise<Deno.CommandOutput> {
      return Promise.reject(new Deno.errors.NotFound());
    }
  }
  assertEquals(await hostClaudeStatus(signal, MissingCommand), {
    code: 127,
    stdout: "",
  });
});
