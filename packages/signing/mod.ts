// SPDX-License-Identifier: LGPL-3.0-only
export { AgentClient, AgentError, type AgentIdentity } from "./agent.ts";
export {
  fingerprint,
  publicKeyFileFingerprint,
  signingKeyType,
  verifySshSignature,
} from "./keys.ts";
export { openRestrictedAgent } from "./restricted-agent.ts";
export {
  captureOwnedSocket,
  installSigning,
  type SigningDirectory,
  signingProcessOwner,
  signingSocketName,
} from "./install.ts";
export {
  renderGitSigningWrapper,
  signingWrapperMarker,
  signingWrapperVersion,
} from "./git-wrapper.ts";
export {
  checkSignFlags,
  parseSshsigPreimage,
  SshsigError,
  type SshsigPreimage,
} from "./sshsig.ts";
