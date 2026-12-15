// SPDX-License-Identifier: LGPL-3.0-only
import { fromFileUrl } from "@std/path";
import { loadServiceConfig } from "../../core/mod.ts";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import { tempDir } from "./resources.ts";

export const defaultsPath = fromFileUrl(
  new URL("../../defaults/otk.toml", import.meta.url),
);
export const nativeAdapterEnv = {
  OTK_ADAPTERS_OVERRIDE: "true",
  OTK_ADAPTERS_ENABLED: composition.hostKinds.join(","),
} as const;

export async function fixture(): Promise<string> {
  return await tempDir("unit-");
}
export function cfg() {
  return loadServiceConfig({
    defaultsPath,
    env: nativeAdapterEnv,
  }).config;
}
