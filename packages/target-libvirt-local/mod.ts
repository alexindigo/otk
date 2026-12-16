// SPDX-License-Identifier: LGPL-3.0-only
export {
  LIBVIRT_LOCAL_DESCRIPTOR,
  LIBVIRT_PUBLIC_CONFIG_KEYS,
  type LibvirtTargetConfig,
  type LibvirtUri,
  publicLibvirtTargetConfig,
  validateLibvirtTargetConfig,
} from "./config.ts";
export {
  createLibvirtLocalProvider,
  LibvirtLocalProvider,
  type LibvirtProviderPorts,
} from "./provider.ts";
export type { SshProcess, SshSpawner } from "@otk/target-ssh-core";
export {
  parseDomainState,
  parseDomifaddrOutput,
  parseSnapshotListOutput,
  type VirshOutput,
  type VirshRunner,
} from "./virsh.ts";
