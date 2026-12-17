// SPDX-License-Identifier: LGPL-3.0-only
export {
  publicSshTargetConfig,
  SSH_TARGET_DESCRIPTOR,
  SSH_TARGET_PUBLIC_CONFIG_KEYS,
  type SshTargetConfig,
  validateSshTargetConfig,
} from "./config.ts";
export {
  createSshTargetProvider,
  DEFAULT_SSH_STATUS_TIMEOUT_MS,
  SshTargetProvider,
  type SshTargetProviderPorts,
} from "./provider.ts";
export type { SshPlatform, SshProcess, SshSpawner } from "@otk/target-ssh-core";
