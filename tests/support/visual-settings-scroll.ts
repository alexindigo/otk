// SPDX-License-Identifier: LGPL-3.0-only
const settingsFrames = new Set([
  "cta-activate-account@1280",
  "cta-add-server@1280",
  "cta-complete-sign-in@1280",
  "cta-connect-provider@1280",
  "cta-remove-account@1280",
  "cta-rename-account@1280",
  "cta-start-sign-in@1280",
]);

/** Join the real Settings scroll owner, without changing unrelated captures. */
export async function settleSettingsScroll(
  scene: string,
  width: number,
  waitForIdle: (selector: string) => Promise<void>,
): Promise<void> {
  if (!settingsFrames.has(`${scene}@${width}`)) return;
  await waitForIdle(
    ".otk-scroll-frame:has(> .otk-settings-body).is-scrolling",
  );
}
