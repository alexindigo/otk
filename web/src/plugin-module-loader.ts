// SPDX-License-Identifier: LGPL-3.0-only
import type { PluginModuleLoader } from "@otk/ui";

/** Inline scoped styles retain the external stylesheet's asset resolution base. */
export function rebasePluginCssUrls(
  css: string,
  stylesheetUrl: string,
): string {
  // Skip comments and ordinary strings; only url() tokens name external assets.
  const tokens =
    /\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|(?<![\w-])url\(\s*(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|([^)]*?))\s*\)/gi;
  function rebase(
    token: string,
    double: string | undefined,
    single: string | undefined,
    plain: string | undefined,
  ): string {
    const raw = (double ?? single ?? plain)?.trim();
    // URL syntax, not navigation admission: absolute references already have
    // their own base. Only relative asset references need the stylesheet URL.
    if (
      !raw || raw.startsWith("#") || raw.startsWith("/") || URL.canParse(raw)
    ) return token;
    try {
      return `url("${new URL(raw, stylesheetUrl).href}")`;
    } catch {
      return token;
    }
  }
  return css.replace(tokens, rebase);
}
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
    return rebasePluginCssUrls(await response.text(), url);
  },
};
