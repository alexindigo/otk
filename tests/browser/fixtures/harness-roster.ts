// SPDX-License-Identifier: LGPL-3.0-only
import type { HarnessInstance, ServerFrame } from "@otk/protocol";

type Advertisement = Extract<ServerFrame, { t: "welcome" | "harness" }>;
type CapabilityPatch = Partial<
  Pick<HarnessInstance, "capabilities" | "containerTerminal">
>;

/** Patch current server advertisements, not their legacy projections. */
export function patchHarnessCapabilities(
  frame: Advertisement,
  patch: (target: Readonly<HarnessInstance>) => CapabilityPatch,
): Advertisement {
  const describe = (target: HarnessInstance) => ({
    ...target,
    ...patch(target),
  });
  if (frame.t === "welcome") {
    const { roster } = frame;
    if (!roster) throw new Error("Expected a welcome roster from the server");
    return {
      ...frame,
      roster: { ...roster, instances: roster.instances.map(describe) },
    };
  }
  if (!frame.target) throw new Error("Expected a scoped harness update");
  return { ...frame, target: describe(frame.target) };
}
