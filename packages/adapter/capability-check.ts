// SPDX-License-Identifier: LGPL-3.0-only
import type { AdapterInstance } from "./adapter.ts";
import type { SessionCapabilities } from "./facts.ts";

/** Methods an instance must have for each flag it reports as true. */
const required: {
  readonly [Flag in keyof Required<SessionCapabilities>]: readonly string[];
} = {
  watchTranscript: ["transcripts.watch", "transcripts.unwatch"],
  send: ["turns.send"],
  deliveryModes: ["turns.send"],
  abort: ["turns.abort"],
  resume: ["turns.resume"],
  createSession: ["sessions.create"],
  archive: ["actions.archive"],
  delete: ["actions.delete"],
  rename: ["actions.rename"],
  fork: ["actions.fork"],
  compact: ["actions.compact"],
  revertHistory: ["revert.revertHistory"],
  revertFiles: ["revert.revertFiles"],
  tree: ["tree.tree"],
  requests: ["requests.list", "requests.reply"],
  tasks: ["tasks.list"],
  options: ["options.list"],
  auth: ["auth.status"],
  quota: ["quota.list"],
  mcp: ["mcp.list"],
};

/** Every method a start reports as available must exist on the instance. */
export function undeclaredCapabilities(
  instance: AdapterInstance,
  capabilities: SessionCapabilities,
): string[] {
  const groups = instance as unknown as Record<
    string,
    Record<string, unknown> | undefined
  >;
  const missing = Object.entries(required).flatMap(([flag, methods]) => {
    const value = capabilities[flag as keyof SessionCapabilities];
    const reported = Array.isArray(value) ? value.length > 0 : value === true;
    if (!reported) return [];
    return methods.filter((path) => {
      const [group, method] = path.split(".");
      return typeof groups[group]?.[method] !== "function";
    });
  });
  return [...new Set(missing)];
}
