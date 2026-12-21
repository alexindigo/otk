// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { nativeFixtureEnv } from "../../../tests/support/native-environment.ts";

Deno.test("only fixture overrides supply native state and credentials", () => {
  assertEquals(
    nativeFixtureEnv({ OPENCODE_DB: ":memory:" }, {
      PATH: "/usr/bin",
      OPENCODE_DB: "/live/opencode.db",
      OPENCODE_CONFIG: "/live/opencode.json",
      OPENCODE_PASSWORD: "live-password",
      OPENCODE_FUTURE_FLAG: "live-setting",
      OTK_CONFIG: "/live/otk.toml",
      XDG_DATA_HOME: "/live/data",
      XDG_STATE_HOME: "/live/state",
    }),
    { PATH: "/usr/bin", OPENCODE_DB: ":memory:" },
  );
});

test("the native version child cannot see the runner's OpenCode environment", async () => {
  const root = await tempDir("native-env-");
  const binary = join(root, "native-version-probe");
  await Deno.writeTextFile(
    binary,
    `#!/bin/sh
test "$1" = --version || exit 1
test "\${OPENCODE_DB+x}\${OPENCODE_CONFIG+x}\${OPENCODE_PASSWORD+x}" = "" || {
  echo 'runner OpenCode environment leaked into version probe' >&2
  exit 1
}
printf '%s\\n' 2.2.6
`,
    { mode: 0o700 },
  );
  const child = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "tests/support/native.ts"],
    env: {
      OTK_TEST_OPENCODE: binary,
      OPENCODE_DB: join(root, "must-not-open.db"),
      OPENCODE_CONFIG: join(root, "must-not-read.json"),
      OPENCODE_PASSWORD: "not-a-real-password",
    },
  }).output();
  assertEquals(child.code, 0, new TextDecoder().decode(child.stderr));
});
