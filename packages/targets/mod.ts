// SPDX-License-Identifier: LGPL-3.0-only
export {
  isManagedTargetsWrapper,
  renderTargetsCliWrapper,
  renderTargetsLaunchShim,
  targetsWrapperMarker,
  targetsWrapperMarkerPrefix,
} from "./cli-wrapper.ts";
export {
  installTargets,
  removeSocketIfPresent,
  TARGETS_DIR_REL,
  TARGETS_SOCKET_NAME,
  type TargetsDirectory,
} from "./install.ts";
