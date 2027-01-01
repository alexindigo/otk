// SPDX-License-Identifier: LGPL-3.0-only
import type { TargetDiscoverOptions, TargetPreset } from "@otk/target-contract";
import { createHash } from "node:crypto";
import {
  adbArgs,
  type AdbCommandSpawner,
  bindAdbAbort,
  boundedAdbText,
  defaultAdbCommandSpawner,
} from "./command.ts";
import {
  DEFAULT_ADB_WORKSPACE,
  validateAdbDeviceConfig,
  validateAdbSerial,
} from "./config.ts";

export interface AdbDevice {
  readonly serial: string;
  readonly state: string;
  readonly details: Readonly<Record<string, string>>;
}

/** All valid serial lengths fit the application's 64-character target-ID contract. */
export function adbPresetID(serial: string): string {
  return `adb-${
    createHash("sha256").update(validateAdbSerial(serial)).digest("hex").slice(
      0,
      60,
    )
  }`;
}

export function parseAdbDevicesOutput(output: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const line of output.split(/\r?\n/)) {
    const [serial, state, ...tokens] = line.trim().split(/\s+/);
    if (!serial || !state || serial === "List" || serial.startsWith("*")) {
      continue;
    }
    try {
      validateAdbSerial(serial);
    } catch {
      continue;
    }
    const details = Object.fromEntries(tokens.flatMap((token) => {
      const colon = token.indexOf(":");
      return colon > 0 ? [[token.slice(0, colon), token.slice(colon + 1)]] : [];
    }));
    devices.push({ serial, state, details });
  }
  return devices;
}

export async function readAdbDevices(
  spawner: AdbCommandSpawner,
  config: ReturnType<typeof validateAdbDeviceConfig>,
  signal?: AbortSignal,
): Promise<AdbDevice[]> {
  signal?.throwIfAborted();
  const proc = spawner(
    config.adbBinary,
    adbArgs(config, ["devices", "-l"], false),
    { stdin: "null" },
  );
  const unbind = bindAdbAbort(
    proc,
    AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]),
  );
  try {
    const [stdout, , status] = await Promise.all([
      boundedAdbText(proc.stdout),
      boundedAdbText(proc.stderr),
      proc.status,
    ]);
    signal?.throwIfAborted();
    if (status.code !== 0) throw new Error("ADB server unavailable");
    return parseAdbDevicesOutput(stdout);
  } finally {
    unbind();
  }
}

export async function discoverAdbDevices(
  spawner: AdbCommandSpawner = defaultAdbCommandSpawner,
  options?: TargetDiscoverOptions,
): Promise<readonly TargetPreset[]> {
  const config = validateAdbDeviceConfig({ serial: "discovery" });
  try {
    return (await readAdbDevices(spawner, config, options?.signal)).map(
      (device) => {
        const model = device.details.model?.replaceAll("_", " ") ?? "Android";
        return {
          id: adbPresetID(device.serial),
          label: `${model} (${device.serial})`,
          detail: device.state === "unauthorized"
            ? "unauthorized - approve USB debugging on phone"
            : `${device.state}${
              device.details.usb ? ` - usb:${device.details.usb}` : ""
            } - ${DEFAULT_ADB_WORKSPACE}`,
          mode: "static" as const,
          config: validateAdbDeviceConfig({ ...config, serial: device.serial }),
        };
      },
    );
  } catch {
    options?.signal?.throwIfAborted();
    return [];
  }
}
