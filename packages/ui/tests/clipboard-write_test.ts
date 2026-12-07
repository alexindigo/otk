// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  clipboardFailureReason,
  copyText,
  writeClipboardData,
} from "../clipboard.ts";

Deno.test("copyText starts writing before the gesture returns", async () => {
  const entries = [
    [globalThis, "isSecureContext", true],
    [globalThis, "document", { hasFocus: () => true }],
    [navigator, "clipboard", { writeText }],
  ] as const;
  const originals = entries.map(([owner, key]) =>
    Object.getOwnPropertyDescriptor(owner, key)
  );
  const browser = Promise.withResolvers<void>();
  const writes: string[] = [];
  function writeText(value: string) {
    writes.push(value);
    return browser.promise;
  }
  try {
    for (const [owner, key, value] of entries) {
      Object.defineProperty(owner, key, { configurable: true, value });
    }
    const written = copyText("literal source");
    assertEquals(writes, ["literal source"]);
    browser.resolve();
    await written;
  } finally {
    entries.forEach(([owner, key], index) => {
      const original = originals[index];
      if (original) Object.defineProperty(owner, key, original);
      else Reflect.deleteProperty(owner, key);
    });
  }
});

Deno.test("clipboard copies literal text into the native event", () => {
  const values: string[][] = [];
  const data = {
    setData: (type: string, value: string) => values.push([type, value]),
  };
  assertEquals(writeClipboardData(null, "ignored"), false);
  assertEquals(writeClipboardData(data, "one\r\ntwo"), true);
  assertEquals(values, [["text/plain", "one\r\ntwo"]]);
});

Deno.test("clipboard failure reports focus, insecure fallback or the browser refusal", () => {
  assertEquals(
    clipboardFailureReason({ secure: true, focused: false }),
    "The browser page wasn't focused when Copy ran.",
  );
  assertEquals(
    clipboardFailureReason({ secure: false, focused: true }),
    "Clipboard access requires HTTPS, and the browser refused the fallback copy.",
  );
  assertEquals(
    clipboardFailureReason({
      secure: true,
      focused: true,
      cause: new DOMException("Write permission denied.", "NotAllowedError"),
    }),
    "Write permission denied. The fallback copy also failed.",
  );
});
