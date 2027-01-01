// SPDX-License-Identifier: LGPL-3.0-only
export {
  adbWrapperMarker,
  isManagedAdbWrapper,
  renderAdbCliWrapper,
  renderAdbLaunchShim,
} from "./adb-wrapper.ts";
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
  generateBrokerToken,
  installTargets,
  installTargetsWrapper,
  removeSocketIfPresent,
  type TargetBrokerMetadata,
  TARGETS_ADB_SOCKET_NAME,
  TARGETS_BROKER_FILE,
  TARGETS_DIR_REL,
  TARGETS_SOCKET_NAME,
  type TargetsDirectory,
  targetSocketName,
  writeBrokerMetadata,
} from "./install.ts";
