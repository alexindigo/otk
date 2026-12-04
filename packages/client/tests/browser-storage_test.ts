// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  browserStorage,
  browserStorageNotice,
  onBrowserStorageUnavailable,
  tryStorageOperation,
} from "../browser-storage.ts";

Deno.test("blocked storage notifies once and never pretends to have written a value", () => {
  const property = "localStorage";
  const previous = Object.getOwnPropertyDescriptor(globalThis, property);
  const notices: string[] = [];
  const stop = onBrowserStorageUnavailable((area) => {
    notices.push(browserStorageNotice(area));
  });
  const blocked = () => {
    throw new DOMException("Blocked", "SecurityError");
  };
  try {
    Object.defineProperty(globalThis, property, {
      configurable: true,
      get: blocked,
    });
    assertEquals(browserStorage(), null);
    assertEquals(tryStorageOperation(blocked, "sessionStorage"), undefined);
    assertEquals(tryStorageOperation(() => "durable"), "durable");
    assertEquals(notices.length, 1);
    assertStringIncludes(notices[0], "Drafts won't survive a reload.");
    const startup: string[] = [];
    onBrowserStorageUnavailable((area) => startup.push(area))();
    assertEquals(startup, [property]);
  } finally {
    stop();
    if (previous) Object.defineProperty(globalThis, property, previous);
    else Reflect.deleteProperty(globalThis, property);
  }
});
