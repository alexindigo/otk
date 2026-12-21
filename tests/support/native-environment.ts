// SPDX-License-Identifier: LGPL-3.0-only

const runnerKeys = [
  "PATH",
  "HOME",
  "TMPDIR",
  "DENO_DIR",
  "LANG",
  "LC_ALL",
  "LOGNAME",
  "USER",
  "SHELL",
  "TERM",
] as const;

/** Native process settings are fixture inputs, never an ambient env spread. */
export function nativeFixtureEnv(
  overrides: Record<string, string | undefined> = {},
  runner: Record<string, string | undefined> = Deno.env.toObject(),
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of runnerKeys) {
    const value = runner[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Deno merges env by default, so the launch boundary must also clear it. */
export function nativeCommand(
  binary: string,
  options: Omit<Deno.CommandOptions, "clearEnv" | "env"> & {
    env?: Record<string, string | undefined>;
  },
): Deno.Command {
  return new Deno.Command(binary, {
    ...options,
    clearEnv: true,
    env: nativeFixtureEnv(options.env),
  });
}
