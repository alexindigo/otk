// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";

/** The accepted route, published membership, and checkout aggregate answer
 * different questions. Views must not recreate the old session-backed strip. */
function violations(source: string, view = false): string[] {
  return [
    /legacyUnassignedRoot|data-preview\b|kind:\s*["']phantom["']|Not in a task/
        .test(source)
      ? "retired strip policy"
      : undefined,
    view && /membership\??\.kind\s*===?\s*["']unassigned["']/.test(source)
      ? "membership verdict in a view"
      : undefined,
    /kind:\s*["']discovered["']\s*,\s*id:\s*(sessionID|\w+\.sessionID)\b/.test(
        source,
      )
      ? "session identity used as a tab"
      : undefined,
  ].filter((item): item is string => item !== undefined);
}

Deno.test("Discovered navigation borrows published root proof and has no session tabs", async () => {
  for (
    const [path, view] of [
      ["packages/protocol/tab-groups.ts", false],
      ["packages/client/tabs.ts", false],
      ["packages/client/shell-navigation.ts", false],
      ["packages/client/session-tree.ts", false],
      ["packages/ui/components/ProjectTabs.tsx", true],
      ["packages/ui/components/ProjectSessions.tsx", true],
      ["packages/ui/components/DiscoveredPage.tsx", true],
    ] as const
  ) {
    assertEquals(violations(await Deno.readTextFile(path), view), [], path);
  }
  assertEquals(
    violations(`legacyUnassignedRoot(member); <div data-preview={true} />`),
    ["retired strip policy"],
  );
  assertEquals(
    violations(`const visible = node.membership?.kind === "unassigned"`, true),
    ["membership verdict in a view"],
  );
  assertEquals(
    violations(`return { kind: "discovered", id: entry.sessionID }`),
    ["session identity used as a tab"],
  );
});
