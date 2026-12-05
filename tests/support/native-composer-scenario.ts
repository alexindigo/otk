// SPDX-License-Identifier: LGPL-3.0-only
import { serve } from "./http.ts";
import { resources } from "./resources.ts";
import { type BrowserNative, browserScenarioPath } from "./browser-native.ts";

/** Suppress only native reporting; the real native still owns send/defaults. */
export async function nativeComposerScenario(oc: BrowserNative) {
  const bodies: Record<string, unknown>[] = [];
  function proxyTo(origin: string, serving: boolean) {
    const proxy = serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const actual = new URL(request.url), url = new URL(request.url);
        url.pathname = browserScenarioPath(oc, url.pathname, request.method);
        if (
          serving && request.method === "POST" &&
          url.pathname.endsWith("/prompt_async")
        ) bodies.push(await request.clone().json());
        const response = await fetch(
          new Request(origin + actual.pathname + actual.search, request),
        );
        if (
          oc.kind === "opencode-v2-server" && request.method === "GET" &&
          url.pathname === "/model/default"
        ) {
          await response.body?.cancel();
          return Response.json({ data: null });
        }
        if (
          request.method !== "GET" || url.pathname !== "/config"
        ) return response;
        const config = await response.json();
        if (oc.kind === "opencode-v2-server") {
          for (const entry of config) {
            if (entry.type === "document") delete entry.info.model;
          }
        } else delete config.model;
        return Response.json(config);
      },
    );
    resources().defer("native default reporting proxy", () => proxy.shutdown());
    return proxy.addr.port;
  }
  const port = proxyTo(oc.url, true);
  // V1 reads model reporting from its separate companion, not the send endpoint.
  const catalog = await oc.modelCatalog?.();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    harness: catalog
      ? { modelcatalogurl: `http://127.0.0.1:${proxyTo(catalog.url, false)}` }
      : {},
    observe: () => ({ bodies }),
    release() {},
    control(_action: "hold" | "release" | "freeze" | "thaw", _id?: string) {
      throw new Error("No control for native reporting proxy");
    },
  };
}
