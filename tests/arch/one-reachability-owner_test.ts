// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceInventory } from "./analysis.ts";

/** The one HTTP reader of the serving endpoint's health. */
const reader = "packages/client/http-requests.ts";
/** The one owner of reachability: the card, the automatic upgrade and Reload
 * all read its continuity state; nothing probes again and decides otherwise. */
const owner = "packages/client/connection.ts";

const healthPath = /(["'`])\/?(?:api\/)?health\1/;
const healthRead = /\.health\s*\(/;

/** The top-level function or class member a line starts, if any. */
function enclosingMember(line: string): string | undefined {
  return /^(?:export\s+)?(?:async\s+)?function\s+(\w+)/.exec(line)?.[1] ??
    /^ {2}(?:async\s+)?#?(?!(?:if|for|while|switch|catch|return)\b)(\w+)\s*[<(]/
      .exec(line)?.[1];
}

/** Health probes outside the owner, as `path:line: reason`. */
export function secondReachabilityOwners(
  files: ReadonlyMap<string, string>,
): string[] {
  const found: string[] = [];
  for (const [path, text] of files) {
    let member: string | undefined;
    text.split("\n").forEach((line, index) => {
      const code = line.replace(/\/\/.*$/, "");
      member = enclosingMember(code) ?? member;
      // The reader holds the endpoint only inside `health()`: a helper beside
      // it would be a second way to decide reachability.
      if (healthPath.test(code) && (path !== reader || member !== "health")) {
        found.push(`${path}:${index + 1}: reads the health endpoint`);
      }
      if (healthRead.test(code) && path !== owner) {
        found.push(`${path}:${index + 1}: decides reachability`);
      }
    });
  }
  return found;
}

Deno.test("one reachability owner: only the connection reads server health", async () => {
  const sources = await sourceInventory({
    directories: ["packages/client/", "packages/ui/", "web/src/"],
    include: (path) => /\.(?:[cm]?[jt]sx?)$/.test(path),
  });
  assertEquals(secondReachabilityOwners(sources), []);
});

Deno.test("one reachability owner rejects a second probe and accepts the owner", () => {
  assertEquals(
    secondReachabilityOwners(
      new Map([
        [
          "packages/ui/state/shell.ts",
          "reachable: () => fetch(new URL('health', api)).then((r) => r.ok),",
        ],
        ["packages/client/reload.ts", "if (!(await http.health(signal))) {"],
        [owner, "const health = await this.http.health(check.signal, true);"],
        [
          reader,
          [
            "  async health(signal: AbortSignal): Promise<ServerHealth> {",
            '    const response = await fetcher(new URL("health", base), {',
            "function serverHealthResponse(base: URL) {",
            '  return fetch(new URL("health", base));',
            "  probe(signal: AbortSignal) {",
            "    return this.health(signal, false);",
          ].join("\n"),
        ],
        ["packages/ui/Light.tsx", "// Connection health is independent"],
      ]),
    ),
    [
      "packages/ui/state/shell.ts:1: reads the health endpoint",
      "packages/client/reload.ts:1: decides reachability",
      `${reader}:4: reads the health endpoint`,
      `${reader}:6: decides reachability`,
    ],
  );
});
