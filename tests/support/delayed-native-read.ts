// SPDX-License-Identifier: LGPL-3.0-only
import { serve } from "./http.ts";
import { resources } from "./resources.ts";
import type { BrowserNative } from "./browser-native.ts";

/** Hold completed native catalog HTTP responses, not OTK frames or fixtures. */
export async function delayedNativeRead(native: BrowserNative) {
  type Kind = "agents" | "models";
  const gates = new Map<Kind, PromiseWithResolvers<void>>([
    ["agents", Promise.withResolvers()],
    ["models", Promise.withResolvers()],
  ]);
  let failed = false;
  const held: string[] = [];
  const release = (kind?: Kind) => {
    for (const key of kind ? [kind] : [...gates.keys()]) {
      gates.get(key)?.resolve();
      gates.delete(key);
    }
  };
  const forward = (origin: string, paths: readonly string[]) => {
    const proxy = serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const { pathname, search } = new URL(request.url);
        const response = await fetch(
          new Request(new URL(pathname + search, origin), request),
        );
        if (
          request.method !== "GET" || !paths.includes(pathname)
        ) return response;
        const current = gates.get(
          pathname.endsWith("/agent") ? "agents" : "models",
        );
        if (current) {
          held.push(pathname);
          const aborted = Promise.withResolvers<void>();
          const abort = () => aborted.resolve();
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) abort();
          try {
            await Promise.race([current.promise, aborted.promise]);
          } finally {
            request.signal.removeEventListener("abort", abort);
          }
        }
        if (failed || request.signal.aborted) {
          await response.body?.cancel();
          return Response.json({ message: "Fixture catalog unavailable" }, {
            status: 503,
          });
        }
        return response;
      },
    );
    return `http://127.0.0.1:${proxy.addr.port}`;
  };
  const v2 = native.kind === "opencode-v2-server";
  const url = forward(
    native.url,
    v2
      ? ["/api/agent", "/api/model", "/api/provider", "/api/model/default"]
      : ["/agent"],
  );
  const companion = v2 ? undefined : await native.modelCatalog?.();
  const harness = companion
    ? { modelcatalogurl: forward(companion.url, ["/config/providers"]) }
    : {};
  resources().defer("release delayed native catalog responses", release);
  return {
    url,
    harness,
    observe: () => ({ held: [...held] }),
    release,
    control(action: "hold" | "release" | "fail" | "succeed", kind: Kind) {
      if (action === "hold") {
        held.length = 0;
        if (!gates.has(kind)) gates.set(kind, Promise.withResolvers());
      } else if (action === "release") release(kind);
      else failed = action === "fail";
    },
  };
}
