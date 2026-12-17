// SPDX-License-Identifier: LGPL-3.0-only
export {
  isManagedTargetsWrapper,
  renderTargetsCliWrapper,
  renderTargetsLaunchShim,
  targetsWrapperMarker,
  targetsWrapperMarkerPrefix,
} from "./cli-wrapper.ts";
export {
  captureOwnedFile,
  captureOwnedSocket,
  createOwnedFileRemover,
  generateBrokerToken,
  installTargets,
  installTargetsWrapper,
  removeSocketIfPresent,
  type TargetBrokerMetadata,
  TARGETS_BROKER_FILE,
  TARGETS_DIR_REL,
  TARGETS_SOCKET_NAME,
  type TargetsDirectory,
  targetSocketName,
  withBrokerMetadataLock,
  writeBrokerMetadata,
} from "./install.ts";
