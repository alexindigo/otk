// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";

export type GitConfig = Readonly<Record<string, string>>;

/** Git folds the section and variable but preserves the subsection's case. */
export function validateGitConfig(value: unknown): GitConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("git_config: expected a table of strings");
  }
  const entries = new Map<string, string>();
  for (const [key, setting] of Object.entries(value)) {
    const match = /^([a-z0-9-]+)(\.[^\r\n\0]*)?\.([a-z][a-z0-9-]*)$/i.exec(key);
    if (!match || /[\r\n\0]/.test(key)) {
      throw new Error(
        `git_config: invalid Git config key ${JSON.stringify(key)}`,
      );
    }
    if (typeof setting !== "string" || /[\r\n\0]/.test(setting)) {
      throw new Error(`git_config: ${key} must be a single-line string`);
    }
    const canonical = match[1].toLowerCase() + (match[2] ?? "") + "." +
      match[3].toLowerCase();
    if (entries.has(canonical)) {
      throw new Error(`git_config: duplicate Git config key ${key}`);
    }
    entries.set(canonical, setting);
  }
  return Object.fromEntries(entries);
}

function quoteGitCommand(path: string): string {
  return /^[a-zA-Z0-9/_.-]+$/.test(path)
    ? path
    : `'${path.replaceAll("'", "'\\''")}'`;
}

export function mergeGitConfig(home: string, overrides?: GitConfig): GitConfig {
  const program = join(home, ".local/bin/git-ssh-sign");
  // Git splits command options into arguments; gpg.ssh.program is a path.
  const command = quoteGitCommand(program);
  const merged = {
    "core.sshcommand": quoteGitCommand(join(home, ".local/bin/git-ssh-auth")),
    "gpg.format": "ssh",
    "gpg.ssh.program": program,
    "gpg.ssh.defaultkeycommand": `${command} --default-key`,
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries(merged).filter(function configured([, value]) {
      return value !== "";
    }),
  );
}

export function renderGitConfigEnv(config: GitConfig): string[] {
  const entries = Object.keys(config).sort();
  return [
    `GIT_CONFIG_COUNT=${entries.length}`,
    ...entries.flatMap(function pair(key, index) {
      return [
        `GIT_CONFIG_KEY_${index}=${key}`,
        `GIT_CONFIG_VALUE_${index}=${config[key]}`,
      ];
    }),
  ];
}
