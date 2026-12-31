// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
export function fixtureManifest(id = "example"): Record<string, unknown> {
  return {
    manifestVersion: 1,
    id,
    name: "Example",
    version: "1.0.0",
    runtime: { server: "service.js" },
    hooks: ["session.settled", "session.reconcile"],
    capabilities: { network: false, sendPrompt: true },
    ui: {
      composerControls: [{
        id: "watch",
        kind: "toggle",
        slot: "composer.settings",
        after: "owner",
        icon: "baby",
        label: "Watch",
        rootOnly: true,
        requiresSettlement: true,
      }],
    },
  };
}
export async function writePlugin(
  root: string,
  id = "example",
  service = "export function activate() {}",
): Promise<string> {
  const directory = join(root, id);
  await Deno.mkdir(directory, { recursive: true });
  await Deno.writeTextFile(
    join(directory, "manifest.json"),
    JSON.stringify(fixtureManifest(id)),
  );
  await Deno.writeTextFile(join(directory, "service.js"), service);
  return directory;
}
