// SPDX-License-Identifier: LGPL-3.0-only
import {
  TargetError,
  type TargetProviderDescriptor,
} from "@otk/target-contract";

export const DEFAULT_ADB_WORKSPACE = "/data/local/tmp/otk-work";
export const ADB_DEVICE_PUBLIC_CONFIG_KEYS = [
  "serial",
  "workspace",
  "adbHost",
  "adbPort",
  "adbBinary",
] as const;

export interface AdbDeviceConfig extends Readonly<Record<string, unknown>> {
  readonly serial: string;
  readonly workspace: string;
  readonly adbHost: string;
  readonly adbPort: number;
  readonly adbBinary: string;
}

export function invalidAdb(message: string): never {
  throw new TargetError("invalid_request", message, { status: 400 });
}

export function hasAdbControlCharacters(value: string): boolean {
  return Array.from(value).some((c) =>
    c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127
  );
}

export function validateAdbSerial(value: unknown): string {
  if (
    typeof value !== "string" || !/^[A-Za-z0-9._:@-]{1,128}$/.test(value) ||
    value.startsWith("-") || value.includes("..")
  ) invalidAdb("Invalid ADB serial");
  return value;
}

export function validateAdbWorkspace(value: unknown): string {
  if (
    typeof value !== "string" || !value.startsWith("/") ||
    hasAdbControlCharacters(value) || value.split("/").includes("..")
  ) {
    invalidAdb("ADB workspace must be an absolute path without traversal");
  }
  const path = "/" + value.split("/").filter((p) => p && p !== ".").join("/");
  if (path === "/" || path === "/tmp" || path.startsWith("/tmp/")) {
    invalidAdb("ADB workspace must be disk-backed, not /tmp");
  }
  return path;
}

export function validateAdbDeviceConfig(
  config: Readonly<Record<string, unknown>>,
): AdbDeviceConfig {
  const serial = validateAdbSerial(config.serial);
  const workspace = validateAdbWorkspace(
    config.workspace ?? DEFAULT_ADB_WORKSPACE,
  );
  const adbHost = config.adbHost ?? "127.0.0.1";
  if (
    typeof adbHost !== "string" || !/^[A-Za-z0-9.:[\]_-]+$/.test(adbHost) ||
    adbHost.startsWith("-")
  ) invalidAdb("Invalid ADB host");
  const adbPort = config.adbPort ?? 5037;
  if (
    typeof adbPort !== "number" || !Number.isInteger(adbPort) || adbPort < 1 ||
    adbPort > 65535
  ) invalidAdb("Invalid ADB port");
  const adbBinary = config.adbBinary ?? "adb";
  if (
    typeof adbBinary !== "string" || (adbBinary !== "adb" &&
      (!adbBinary.startsWith("/") || !/^\/[A-Za-z0-9._/-]+$/.test(adbBinary) ||
        adbBinary.split("/").includes("..")))
  ) invalidAdb("Invalid ADB binary");
  return { serial, workspace, adbHost, adbPort, adbBinary };
}

export function publicAdbDeviceConfig(
  config: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const validated = validateAdbDeviceConfig(config);
  return Object.fromEntries(
    ADB_DEVICE_PUBLIC_CONFIG_KEYS.map((key) => [key, validated[key]]),
  );
}

/** Relative and absolute paths share the same strict workspace boundary. */
export function resolveAdbPath(workspace: string, path = ""): string {
  const root = validateAdbWorkspace(workspace);
  if (hasAdbControlCharacters(path) || path.split("/").includes("..")) {
    invalidAdb("ADB path escapes workspace");
  }
  const resolved = validateAdbWorkspace(
    path.startsWith("/") ? path : `${root}/${path}`,
  );
  if (resolved !== root && !resolved.startsWith(root + "/")) {
    invalidAdb("ADB path escapes workspace");
  }
  return resolved;
}

export const ADB_DEVICE_DESCRIPTOR: TargetProviderDescriptor = {
  kind: "adb-device",
  label: "Android Device (ADB)",
  description:
    "Scoped Android debugging through the host ADB server. No USB passthrough.",
  modes: ["static"],
  supportedCapabilities: {},
  fields: [
    { key: "serial", title: "Device serial", type: "string", required: true },
    {
      key: "workspace",
      title: "Workspace",
      type: "string",
      required: true,
      default: DEFAULT_ADB_WORKSPACE,
    },
    {
      key: "adbHost",
      title: "ADB server host",
      type: "string",
      default: "127.0.0.1",
    },
    {
      key: "adbPort",
      title: "ADB server port",
      type: "integer",
      default: 5037,
      minimum: 1,
      maximum: 65535,
    },
    { key: "adbBinary", title: "ADB binary", type: "string", default: "adb" },
  ],
};
