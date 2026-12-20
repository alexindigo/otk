// SPDX-License-Identifier: LGPL-3.0-only
export {
  assertPathStrictlyInsideDir,
  extractHypervisorConfig,
  isPathStrictlyInsideDir,
  LIBVIRT_LOCAL_DESCRIPTOR,
  LIBVIRT_PUBLIC_CONFIG_KEYS,
  type LibvirtCloneStrategy,
  type LibvirtHypervisorConfig,
  type LibvirtPoolConfig,
  type LibvirtTargetConfig,
  type LibvirtUri,
  normalizeLibvirtUuid,
  publicLibvirtTargetConfig,
  validateLibvirtDomainName,
  validateLibvirtPoolConfig,
  validateLibvirtTargetConfig,
  validateStorageDir,
} from "./config.ts";
export {
  discoverLibvirtPresets,
  type LibvirtDiscoveryPorts,
} from "./discover.ts";
export {
  createLibvirtLocalProvider,
  LibvirtLocalProvider,
  type LibvirtProviderPorts,
} from "./provider.ts";
export type { SshProcess, SshSpawner } from "@otk/target-ssh-core";
export {
  createHypervisorCommandRunner,
  createHypervisorVirshRunner,
  defaultLocalCommandRunner,
  defaultRemoveLocalOverlayFile,
  type DomainBlockDevice,
  formatOtkManagedMetadata,
  type HypervisorCommandRunner,
  hypervisorKnownHostsKey,
  isDomainNotFoundError,
  OTK_METADATA_KEY,
  OTK_METADATA_URI,
  type OtkManagedMetadata,
  parseDomainListOutput,
  parseDomainState,
  parseDomblklistOutput,
  parseDomifaddrOutput,
  parseDomuuidOutput,
  parseOtkManagedMetadata,
  parseSnapshotListOutput,
  runHypervisorCommandOverSsh,
  type VirshOutput,
  type VirshRunner,
} from "./virsh.ts";
