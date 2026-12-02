// SPDX-License-Identifier: LGPL-3.0-only
import { registry } from "./artifacts.ts";
import { desktopScene, desktopScenes } from "./desktop.ts";
import { settle, test } from "./fixtures.ts";

// The profiles have different seeded facts and run one at a time. A worker
// owns only its profile's controller and Chromium.
test.use({ desktop: true });
for (const key of Object.keys(registry.frames)) {
  const [scene, width] = key.split("@");
  if (!desktopScenes.has(scene)) continue;
  test(key, { tag: "@visual" }, async ({ browser, state, run }, info) => {
    await desktopScene(scene, Number(width), browser, state, run, settle, info);
  });
}
