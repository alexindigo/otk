// SPDX-License-Identifier: LGPL-3.0-only
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import { isAbsolute, join } from "@std/path";

/** Resolve the Docker fixture's shared XDG data root and explicit child envs. */
export function dockerFixtureLaunch(
  runner: Record<string, string | undefined> = Deno.env.toObject(),
): {
  instance: string;
  home: string;
  xdg: string;
  data: string;
  discoveryEnv: Record<string, string>;
  bindEnv: Record<string, string | undefined>;
} {
  const home = runner.HOME ?? "";
  // Keep the real XDG roots so Podman in the child and fixture resolve the
  // same store and configuration. Only the OTK state DB stays test-private.
  const xdg = runner.XDG_DATA_HOME || join(home, ".local/share");
  if (!isAbsolute(home) || !isAbsolute(xdg)) {
    throw new Error("Expected absolute HOME and XDG data paths");
  }
  return {
    instance: OTHER_CONTAINER_PROGRAM,
    home,
    xdg,
    data: join(xdg, "otk/instances", OTHER_CONTAINER_PROGRAM),
    discoveryEnv: { XDG_DATA_HOME: xdg },
    bindEnv: {
      XDG_DATA_HOME: xdg,
      XDG_RUNTIME_DIR: runner.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: runner.DBUS_SESSION_BUS_ADDRESS,
    },
  };
}
