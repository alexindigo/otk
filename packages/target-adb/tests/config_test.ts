// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import {
  ADB_DEVICE_DESCRIPTOR,
  ADB_DEVICE_PUBLIC_CONFIG_KEYS,
  DEFAULT_ADB_WORKSPACE,
  hasAdbControlCharacters,
  publicAdbDeviceConfig,
  resolveAdbPath,
  validateAdbDeviceConfig,
  validateAdbSerial,
  validateAdbWorkspace,
} from "../mod.ts";

Deno.test("ADB config defaults and public projection are explicit", () => {
  assertEquals(hasAdbControlCharacters("safe"), false);
  assertEquals(hasAdbControlCharacters("unsafe\n"), true);
  const config = validateAdbDeviceConfig({
    serial: "68041JEA300282",
    secret: "never",
  });
  assertEquals(config, {
    serial: "68041JEA300282",
    workspace: DEFAULT_ADB_WORKSPACE,
    adbHost: "127.0.0.1",
    adbPort: 5037,
    adbBinary: "adb",
  });
  assertEquals(Object.keys(publicAdbDeviceConfig(config)), [
    ...ADB_DEVICE_PUBLIC_CONFIG_KEYS,
  ]);
  assertEquals(ADB_DEVICE_DESCRIPTOR.kind, "adb-device");
  assertEquals(ADB_DEVICE_DESCRIPTOR.modes, ["static"]);
});

Deno.test("ADB validation rejects injection, option confusion and invalid endpoints", () => {
  for (
    const serial of [
      "",
      "-s",
      "a..b",
      "a b",
      "a\nb",
      "x;id",
      "$(id)",
      "a/b",
      "a".repeat(129),
    ]
  ) {
    assertThrows(() => validateAdbSerial(serial));
  }
  assertEquals(validateAdbSerial("192.168.1.2:5555"), "192.168.1.2:5555");
  for (const adbHost of ["-x", "a b", "a@b", "x;id", "$(id)", "a\nb"]) {
    assertThrows(() => validateAdbDeviceConfig({ serial: "a", adbHost }));
  }
  for (const adbPort of [0, -1, 65536, 1.5, "5037", NaN]) {
    assertThrows(() => validateAdbDeviceConfig({ serial: "a", adbPort }));
  }
  for (
    const adbBinary of [
      "-x",
      "./adb",
      "adb;id",
      "/bin/ad b",
      "/bin/../adb",
      "/adb\n",
    ]
  ) {
    assertThrows(() => validateAdbDeviceConfig({ serial: "a", adbBinary }));
  }
});

Deno.test("ADB workspace and operation paths cannot escape lexical boundaries", () => {
  for (
    const path of [
      "/tmp",
      "/tmp/a",
      "/",
      "relative",
      "/a/../b",
      "/a\nb",
      "/./tmp/a",
    ]
  ) assertThrows(() => validateAdbWorkspace(path));
  assertEquals(
    validateAdbWorkspace("/data/local/tmp/otk-work/"),
    DEFAULT_ADB_WORKSPACE,
  );
  assertEquals(
    resolveAdbPath(DEFAULT_ADB_WORKSPACE, "a/b"),
    DEFAULT_ADB_WORKSPACE + "/a/b",
  );
  assertEquals(
    resolveAdbPath(DEFAULT_ADB_WORKSPACE, DEFAULT_ADB_WORKSPACE + "/a"),
    DEFAULT_ADB_WORKSPACE + "/a",
  );
  for (
    const path of [
      "../x",
      "/data/local/tmp/otk-work-other/file",
      "/etc/passwd",
      "a\0b",
    ]
  ) {
    assertThrows(() => resolveAdbPath(DEFAULT_ADB_WORKSPACE, path));
  }
});
