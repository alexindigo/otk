// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { resolveDockerConfig, SHIPPED_TEMPLATE } from "../mod.ts";
import { nativeFixtureEnv } from "../../../tests/support/native-environment.ts";
import { dockerFixtureLaunch } from "../../../tests/support/docker-fixture-env.ts";

Deno.test("docker fixture launches agree with the fixture XDG_DATA_HOME without inheriting unrelated env", () => {
  for (
    const [label, xdgDataHome, expectedData] of [
      [
        "custom XDG_DATA_HOME",
        "/custom/xdg-data",
        "/custom/xdg-data/otk/instances/other",
      ],
      [
        "default HOME/.local/share fallback",
        undefined,
        "/home/tester/.local/share/otk/instances/other",
      ],
    ] as const
  ) {
    const runner = {
      PATH: "/usr/bin",
      HOME: "/home/tester",
      XDG_DATA_HOME: xdgDataHome,
      XDG_RUNTIME_DIR: "/run/user/1000",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
      XDG_CONFIG_HOME: "/runner/config",
      XDG_STATE_HOME: "/runner/state",
      OPENCODE_DB: "/runner/opencode.db",
      OTK_CONFIG: "/runner/otk.toml",
    };
    const launch = dockerFixtureLaunch(runner);
    assertEquals(launch.data, expectedData, label);

    const sidecarEnv = nativeFixtureEnv(
      {
        OTK_CONFIG: "/fixture/otk.toml",
        ...launch.discoveryEnv,
        XDG_RUNTIME_DIR: runner.XDG_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: runner.DBUS_SESSION_BUS_ADDRESS,
      },
      runner,
    );
    const bindEnv = nativeFixtureEnv(launch.bindEnv, runner);

    assertEquals(
      resolveDockerConfig(
        SHIPPED_TEMPLATE,
        launch.instance,
        sidecarEnv,
      ).data,
      launch.data,
      `sidecar data root (${label})`,
    );
    assertEquals(
      resolveDockerConfig(
        SHIPPED_TEMPLATE,
        launch.instance,
        bindEnv,
      ).data,
      launch.data,
      `bind-legacy-other data root (${label})`,
    );

    for (const env of [sidecarEnv, bindEnv]) {
      assertEquals(env.OPENCODE_DB, undefined, label);
      assertEquals(env.XDG_CONFIG_HOME, undefined, label);
      assertEquals(env.XDG_STATE_HOME, undefined, label);
    }
    assertEquals(bindEnv.OTK_CONFIG, undefined, label);
  }
});
