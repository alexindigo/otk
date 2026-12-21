// SPDX-License-Identifier: LGPL-3.0-only
export interface DockerTargets {
  wrapper: string;
  open(
    profile: {
      home: string;
      control?: string;
    },
  ): Promise<{ close(): Promise<void> }>;
}

export const launchTargetsProgram = "/usr/local/bin/otk-target";
