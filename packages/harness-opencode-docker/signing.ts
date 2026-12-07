// SPDX-License-Identifier: LGPL-3.0-only
export interface DockerSigning {
  wrapper: string;
  hasKey(): boolean;
  open(
    profile: {
      home: string;
      mounts: readonly string[];
      required: boolean;
    },
  ): Promise<{ close(): Promise<void> }>;
}

export const launchSigningProgram = "/usr/local/bin/otk-git-sign";
export const compatibilitySigningProgram = "/opt/1Password/op-ssh-sign";

export function signingLaunchEnvironment(
  env: readonly string[],
  selected: boolean,
): readonly string[] {
  if (!selected) return env;
  const config = [
    ["gpg.format", "ssh"],
    ["gpg.ssh.program", launchSigningProgram],
    ["commit.gpgsign", "true"],
    ["tag.gpgsign", "true"],
    ["gpg.ssh.defaultKeyCommand", `${launchSigningProgram} --default-key`],
  ];
  const raw = env.findLast((entry) => entry.startsWith("GIT_CONFIG_COUNT="));
  const count = raw ? Number(raw.slice("GIT_CONFIG_COUNT=".length)) : 0;
  if (!Number.isSafeInteger(count) || count < 0 || count > 1024) {
    throw new Error("Invalid template GIT_CONFIG_COUNT");
  }
  function keep(value: string) {
    if (value.startsWith("GIT_CONFIG_COUNT=")) return false;
    const index = value.match(/^GIT_CONFIG_(?:KEY|VALUE)_(\d+)=/)?.[1];
    return index === undefined || Number(index) < count;
  }
  return [
    ...env.filter(keep),
    `GIT_CONFIG_COUNT=${count + config.length}`,
    ...config.flatMap(function entry([key, value], index) {
      return [
        `GIT_CONFIG_KEY_${count + index}=${key}`,
        `GIT_CONFIG_VALUE_${count + index}=${value}`,
      ];
    }),
  ];
}
