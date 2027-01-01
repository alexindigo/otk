// SPDX-License-Identifier: LGPL-3.0-only
export {
  containerPathKey,
  createDockerProfile,
  createMaterializedDockerProfile,
  demoteDockerProfile,
  dockerConfig,
  dockerConfigForProfile,
  dockerDigestPath,
  legacyDockerProfile,
  loadContainerTemplates,
  loadDockerProfile,
  promoteDockerProfile,
  protectedContainerPaths,
  recordedDockerProfiles,
  resolveDockerConfig,
  validateContainerPaths,
} from "./config.ts";
export type { DockerConfig, DockerProfile } from "./config.ts";
export { seedUpgradeHome } from "./upgrade-seed.ts";
export { bindLegacyOther, legacyOtherCustody } from "./custody.ts";
export {
  type ContainerTemplate,
  containerTemplatePaths,
  isInjected,
  type LoadedContainerTemplate,
  type TemplateKind,
  templateKind,
} from "./template.ts";
export { TemplatePathEditError, writeTemplatePaths } from "./template-edit.ts";
export {
  applyPathOverrides,
  editPathOverrides,
  effectiveContainerPaths,
  mergePathOverrides,
  type PathOverride,
} from "./path-overrides.ts";
export { SHIPPED_TEMPLATE } from "./templates.ts";
export {
  createDockerHarness,
  createDockerPlace,
  dockerDisplayName,
} from "./harness.ts";
export type { DockerLifecycle } from "./harness.ts";
export { NeedsRecovery, recordedDockerConfig } from "./snapshot.ts";
export {
  containerPidsLimitArgs,
  DEFAULT_CONTAINER_PIDS_LIMIT,
  dockerPaths,
} from "./instance.ts";
export type { DockerPaths, DockerStatus } from "./instance.ts";
export type { PodmanRunner } from "./podman.ts";
export { runPodman } from "./podman.ts";
export { containerEnvironmentView } from "./environment-view.ts";
export {
  type DockerTargets,
  launchAdbProgram,
  launchTargetsProgram,
} from "./targets.ts";
export { type DockerSigning, launchSshProgram } from "./signing.ts";
