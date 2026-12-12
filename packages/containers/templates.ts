// SPDX-License-Identifier: LGPL-3.0-only
import type { ContainerTemplate } from "./template.ts";

export const OPENCODE_VERSION = "2.5.1";
export const SHIPPED_TEMPLATE = {
  name: "opencode-debian",
  label: "opencode + Claude Code (Debian)",
  image:
    "docker.io/library/buildpack-deps@sha256:43871fe79d288129dd83926d17113fc25c44a1ef5aef1244cea470c2cf7457a7",
  network: "pasta",
  opencode: {
    version: OPENCODE_VERSION,
    url:
      "https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz",
    sha256: "44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def",
  },
  claude: {
    version: "2.1.323",
    url:
      "https://downloads.claude.ai/claude-code-releases/2.1.323/linux-x64/claude",
    sha256: "604d29a6869409106b6a1110bdadcc8b72e8654a5a865d23258f938a696e348e",
  },
  mounts: ["~/Projects"],
  shared: ["~/.config/opencode"],
  readonly: [],
  env: [],
} as const satisfies ContainerTemplate;
