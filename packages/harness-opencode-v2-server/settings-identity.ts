// SPDX-License-Identifier: LGPL-3.0-only
export const settingsIdentity = {
  kind: "opencode-v2",
  label: "OpenCode V2",
  description: "Connects to a V2 server on the host or in a container.",
  runtimeKinds: ["opencode-v2-server", "opencode-in-docker"],
} as const;
