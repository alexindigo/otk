// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessInstance } from "./messages.ts";
import { type ExecutionProfile, OTHER_CONTAINER_PROGRAM } from "./programs.ts";

/** Identity is used to classify an instance, never as display text. The
 * principal's Programs projection supplies the owner and recorded recipe. */
export function instanceLabel(
  target?: Pick<HarnessInstance, "id" | "kind" | "container">,
  profile?: Pick<
    ExecutionProfile,
    "instance" | "label" | "templateLabel" | "status"
  >,
  withStatus = false,
): string {
  const id = target?.id ?? profile?.instance;
  if (id === OTHER_CONTAINER_PROGRAM) return "Unassigned container (legacy)";
  if (id === "host" || id === "" && target?.kind !== "opencode-in-docker") {
    return "This machine";
  }
  if (!profile) {
    return target?.container || target?.kind === "opencode-in-docker"
      ? "Container"
      : "Agent service";
  }
  const name = `${profile.label}: ${profile.templateLabel}`;
  if (!withStatus) return name;
  const state = target?.container?.status ?? profile.status;
  if (state === "running") return `${name} (Running)`;
  if (state === "stopped") return `${name} (Stopped)`;
  return name;
}
