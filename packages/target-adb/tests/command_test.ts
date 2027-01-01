// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

Deno.test("default spawner discovers SDK-only adb through inherited PATH with a cleared child environment", async () => {
  const root = await Deno.makeTempDir({ prefix: "adb-" });
  try {
    await Deno.writeTextFile(
      root + "/adb",
      '#!/bin/sh\n[ -z "$ADB_TEST_SECRET" ] || exit 3\nprintf "List of devices attached\\nSDK_ONLY\\tdevice model:SDK_Phone\\n"\n',
      { mode: 0o700 },
    );
    const module = new URL("../discover.ts", import.meta.url).href;
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "eval",
        `import { discoverAdbDevices } from ${
          JSON.stringify(module)
        }; console.log(JSON.stringify(await discoverAdbDevices()));`,
      ],
      env: { PATH: root, ADB_TEST_SECRET: "must-not-leak" },
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
    const devices = JSON.parse(new TextDecoder().decode(result.stdout));
    assertEquals(devices.length, 1);
    assertEquals(devices[0].config.serial, "SDK_ONLY");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("default spawner uses the fixed PATH fallback when host PATH is empty", async () => {
  const module = new URL("../command.ts", import.meta.url).href;
  const result = await new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      `import { defaultAdbCommandSpawner } from ${JSON.stringify(module)};
      const child = defaultAdbCommandSpawner("/bin/sh", ["-c", 'printf "%s" "$PATH"'], {stdin:"null"});
      const [out, , status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.status]);
      console.log(out); Deno.exit(status.code);`,
    ],
    env: { PATH: "" },
  }).output();
  assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  assertEquals(
    new TextDecoder().decode(result.stdout).trim(),
    "/usr/local/bin:/usr/bin:/bin",
  );
});
