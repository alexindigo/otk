// SPDX-License-Identifier: LGPL-3.0-only
import type { PluginModuleLoader } from "@otk/ui";

/** Credentialed module-map preload keeps relative ESM imports at their original URL. */
export function credentialedModule(url: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.crossOrigin = "use-credentials";
    preload.href = url;
    preload.onload = () => {
      preload.remove();
      resolve();
    };
    preload.onerror = () => {
      preload.remove();
      reject(new Error("Plugin module could not be loaded"));
    };
    document.head.append(preload);
  });
}
export const pluginModuleLoader: PluginModuleLoader = {
  async loadModule(url) {
    if (new URL(url).origin !== location.origin) await credentialedModule(url);
    return await import(/* @vite-ignore */ url);
  },
  async loadStyle(url) {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) {
      throw new Error(
        `Plugin stylesheet could not be loaded (${response.status})`,
      );
    }
    return await response.text();
  },
};
