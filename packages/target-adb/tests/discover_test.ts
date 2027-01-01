// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertRejects } from "@std/assert";
import {
  type AdbCommandSpawner,
  adbPresetID,
  discoverAdbDevices,
  parseAdbDevicesOutput,
} from "../mod.ts";

export function textStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      c.close();
    },
  });
}

Deno.test("ADB discovery parses models, unauthorized/offline devices and unique serial IDs", async () => {
  assertMatch(
    adbPresetID("A".repeat(128)),
    /^(?!f-)[a-z0-9][a-z0-9._-]{0,63}$/,
  );
  assertEquals(adbPresetID("A"), adbPresetID("A"));
  assertEquals(adbPresetID("A") === adbPresetID("B"), false);
  const output =
    "List of devices attached\nA device usb:3-6.2 model:Pixel_10a product:a\nB unauthorized\nC offline\nbad/serial device\n* daemon started successfully\n";
  assertEquals(parseAdbDevicesOutput(output).map((d) => d.serial), [
    "A",
    "B",
    "C",
  ]);
  const spawn: AdbCommandSpawner = (binary, args, options) => {
    assertEquals(binary, "adb");
    assertEquals(args, ["-H", "127.0.0.1", "-P", "5037", "devices", "-l"]);
    assertEquals(options.stdin, "null");
    return {
      stdout: textStream(output),
      stderr: textStream(""),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };
  const presets = await discoverAdbDevices(spawn);
  assertEquals(presets[0].label, "Pixel 10a (A)");
  assertEquals(presets[0].config.serial, "A");
  assertMatch(presets[1].detail!, /approve USB debugging/);
  assertEquals(new Set(presets.map((p) => p.id)).size, 3);
  assertEquals(
    await discoverAdbDevices(() => {
      throw new Deno.errors.NotFound();
    }),
    [],
  );
});

Deno.test("ADB discovery fails safely on unavailable daemon and respects abort", async () => {
  const spawn: AdbCommandSpawner = () => ({
    stdout: textStream(""),
    stderr: textStream("unreachable"),
    status: Promise.resolve({ code: 1 }),
    kill() {},
  });
  assertEquals(await discoverAdbDevices(spawn), []);
  const abort = new AbortController();
  abort.abort();
  await assertRejects(() =>
    discoverAdbDevices(spawn, { signal: abort.signal })
  );
});
