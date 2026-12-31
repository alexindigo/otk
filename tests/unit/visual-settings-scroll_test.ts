// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { settleSettingsScroll } from "../support/visual-settings-scroll.ts";

Deno.test("Settings scroll readiness is scoped to the seven declared CTA frames", async () => {
  const scenes = [
    "cta-activate-account",
    "cta-add-server",
    "cta-complete-sign-in",
    "cta-connect-provider",
    "cta-remove-account",
    "cta-rename-account",
    "cta-start-sign-in",
  ];
  const calls: string[] = [];
  for (const scene of scenes) {
    await settleSettingsScroll(scene, 1280, (selector) => {
      calls.push(selector);
      return Promise.resolve();
    });
  }
  assertEquals(
    calls,
    scenes.map(() =>
      ".otk-scroll-frame:has(> .otk-settings-body).is-scrolling"
    ),
  );
  for (
    const [scene, width] of [
      ["composer-idle", 1280],
      ["settings-rows", 1280],
      ["project-inactive-held", 600],
      ["cta-remove-account", 600],
    ] as const
  ) {
    await settleSettingsScroll(scene, width, () => {
      throw new Error("Unrelated capture acquired a Settings wait");
    });
  }
});

Deno.test("Settings capture awaits the published scroll-idle condition", async () => {
  const idle = Promise.withResolvers<void>();
  const events: string[] = [];
  let completed = false;
  const work = settleSettingsScroll("cta-remove-account", 1280, () => {
    events.push("waiting");
    return idle.promise;
  }).then(() => completed = true);
  await Promise.resolve();
  assertEquals(events, ["waiting"]);
  assertEquals(completed, false);
  idle.resolve();
  await work;
  assertEquals(completed, true);
});

Deno.test("Settings readiness failure remains a capture failure", async () => {
  await assertRejects(
    () =>
      settleSettingsScroll(
        "cta-add-server",
        1280,
        () => Promise.reject(new Error("Scroll owner did not become idle")),
      ),
    Error,
    "Scroll owner did not become idle",
  );
});
