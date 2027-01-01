// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { sourceInventory } from "./analysis.ts";
import { nodes, parse } from "./syntax.ts";

export const TARGET_PROVIDER_KINDS = [
  "adb-device",
  "libvirt-local",
  "ssh-target",
  "proxmox-lxc",
  "digitalocean",
] as const;

const PROVIDER_KIND_PATTERN = new RegExp(
  `\\b(?:${
    TARGET_PROVIDER_KINDS.map((k) => k.replaceAll("-", "\\-")).join("|")
  })\\b`,
);

export function isAllowedTargetProviderPath(path: string): boolean {
  if (path === "main.ts") return true;
  if (/^packages\/target-[^/]+\//.test(path)) return true;
  if (/(^|\/)tests\//.test(path)) return true;
  if (/(?:[._-](?:test|spec))\.[cm]?[jt]sx?$/.test(path)) return true;
  return false;
}

export function scanTargetProviderLeaks(
  path: string,
  source: string,
): string[] {
  if (isAllowedTargetProviderPath(path)) return [];
  if (!/\.[cm]?[jt]sx?$/.test(path)) return [];
  const hits: string[] = [];
  for (const node of nodes(parse(source, path))) {
    let text: string | undefined;
    if (node.type === "StringLiteral") {
      text = node.value;
    } else if (node.type === "TemplateElement") {
      text = node.value.cooked ?? node.value.raw;
    } else if (node.type === "JSXText") {
      text = node.value;
    }
    if (!text) continue;
    const match = PROVIDER_KIND_PATTERN.exec(text);
    if (match) {
      const line = node.loc?.start.line ?? 0;
      hits.push(
        `${path}:${line}: target provider kind "${
          match[0]
        }" belongs only in main.ts or packages/target-*`,
      );
    }
  }
  return hits;
}

Deno.test("target provider boundary unit: rejects provider literals in shared layers and permits composition/adapters/tests", () => {
  for (const kind of TARGET_PROVIDER_KINDS) {
    assertEquals(
      scanTargetProviderLeaks(
        "packages/client/targets.ts",
        `const provider = "${kind}";`,
      ).length,
      1,
      kind,
    );
    assertEquals(
      scanTargetProviderLeaks(
        "packages/ui/features/target-settings.tsx",
        `const x = <p>${kind}</p>;`,
      ).length,
      1,
      kind,
    );
    assertEquals(
      scanTargetProviderLeaks(
        "core/features/targets.ts",
        `const p = \`prefix-${kind}\`;`,
      ).length,
      1,
      kind,
    );
    // Allowed locations and comments pass cleanly.
    assertEquals(
      scanTargetProviderLeaks("main.ts", `const p = "${kind}";`),
      [],
      kind,
    );
    assertEquals(
      scanTargetProviderLeaks(
        `packages/target-${kind}/provider.ts`,
        `readonly kind = "${kind}";`,
      ),
      [],
      kind,
    );
    assertEquals(
      scanTargetProviderLeaks(
        "packages/client/tests/targets_test.ts",
        `const p = "${kind}";`,
      ),
      [],
      kind,
    );
    assertEquals(
      scanTargetProviderLeaks(
        "packages/client/targets.ts",
        `// ${kind} in a comment is fine`,
      ),
      [],
      kind,
    );
  }
});

Deno.test("target provider boundary repository: zero concrete provider kinds leak outside main.ts and packages/target-*", async () => {
  const leaks: string[] = [];
  for (const [path, source] of await sourceInventory({ tests: false })) {
    leaks.push(...scanTargetProviderLeaks(path, source));
  }
  assertEquals(leaks, []);
});
