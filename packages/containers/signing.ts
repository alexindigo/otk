// SPDX-License-Identifier: LGPL-3.0-only
export interface DockerSigning {
  wrapper: string;
  sshWrapper?: string;
  wrapperVersion?: number;
  open(
    profile: {
      home: string;
      mounts: readonly string[];
    },
  ): Promise<{ close(): Promise<void> }>;
}

export const launchSigningProgram = "/usr/local/bin/otk-git-sign";
export const launchSshProgram = "/usr/local/bin/ssh";
export const legacyCompatibilityMount = "/opt/1Password/op-ssh-sign";

export const legacySigningConfig = {
  "gpg.format": "ssh",
  "gpg.ssh.program": launchSigningProgram,
  "commit.gpgsign": "true",
  "tag.gpgsign": "true",
  "gpg.ssh.defaultKeyCommand": `${launchSigningProgram} --default-key`,
};

/** Reproduce the old env file only when starting the same legacy container. */
export function legacySigningEnvironment(
  env: readonly string[],
  selected: boolean,
): readonly string[] {
  if (!selected) return env;
  const config = Object.entries(legacySigningConfig);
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
