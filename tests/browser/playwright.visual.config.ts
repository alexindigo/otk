// SPDX-License-Identifier: LGPL-3.0-only
import { defineConfig } from "@playwright/test";
import base from "./playwright.config.ts";

export default defineConfig({
  ...base,
  testMatch: ["visual/canonical.spec.ts"],
  testIgnore: [],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  projects: [{
    name: "visual-canonical",
    metadata: { nativeVersion: "2.2.6" },
  }],
  timeout: 65_000,
  expect: { timeout: 3500 },
  use: {
    ...base.use,
    actionTimeout: 3500,
    video: "off",
    screenshot: "off",
    launchOptions: { args: ["--disable-gpu", "--force-color-profile=srgb"] },
  },
});
