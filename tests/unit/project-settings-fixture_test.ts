// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { prepareProjectSettings } from "../support/project-settings-fixture.ts";
import { tempDir, withResources } from "../support/resources.ts";

Deno.test("project settings fixture primes Git identity and native rules", () =>
  withResources("project settings inputs", async () => {
    for (const kind of ["opencode-v1", "opencode-v2-server"] as const) {
      const directory = await tempDir("native-project-settings-");
      assert(
        (await new Deno.Command("git", {
          args: ["init", "-q", directory],
          stdout: "piped",
          stderr: "piped",
        }).output()).success,
      );
      await prepareProjectSettings(directory, kind);
      const head = await new Deno.Command("git", {
        args: ["-C", directory, "rev-list", "--count", "HEAD"],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(head.success);
      assertEquals(new TextDecoder().decode(head.stdout).trim(), "1");
      const config = JSON.parse(
        await Deno.readTextFile(join(directory, "opencode.json")),
      );
      assertEquals(
        config,
        kind === "opencode-v1"
          ? {
            permission: {
              bash: {
                "*": "ask",
                "printf native-block*": "deny",
                "printf native-allow*": "allow",
              },
            },
          }
          : {
            permissions: [
              { action: "shell", resource: "*", effect: "ask" },
              {
                action: "shell",
                resource: "printf native-block*",
                effect: "deny",
              },
              {
                action: "shell",
                resource: "printf native-allow*",
                effect: "allow",
              },
            ],
          },
      );
    }
  }));
