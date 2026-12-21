// SPDX-License-Identifier: LGPL-3.0-only
import { join } from "@std/path";
import {
  type BrowserNative,
  browserNativeID,
  browserScenarioPath,
} from "./browser-native.ts";
import { serve } from "./http.ts";
import { resources } from "./resources.ts";

type NativeKind = BrowserNative["kind"];
export type HeldNativeLane = "native-inventory" | "native-digest";
type HoldTarget = { lane: HeldNativeLane; sessionID?: string };

function matches(kind: NativeKind, target: HoldTarget, request: Request) {
  if (request.method !== "GET") return false;
  const { pathname } = new URL(request.url);
  const path = browserScenarioPath({ kind }, pathname);
  if (target.lane === "native-inventory") {
    return path ===
      (kind === "opencode-v1" ? "/session/status" : "/session/active");
  }
  // An unviewed, test-owned digest session gives this HTTP hold a precise key.
  // Requests for the session the user opens, including its body, pass through.
  return path === `/session/${target.sessionID}/message`;
}

/** Claim one real native exchange; relay every sibling without waiting. */
export function nativeResponseHold(kind: NativeKind) {
  let hold: {
    target: HoldTarget;
    release: PromiseWithResolvers<void>;
    path?: string;
    pending: boolean;
  } | undefined;

  function arm(lane: HeldNativeLane, sessionID?: string) {
    if (hold) throw new Error("A native HTTP hold is already armed");
    const id = sessionID === undefined ? undefined : browserNativeID(sessionID);
    if (lane === "native-digest" ? !/^ses_[a-zA-Z0-9]+$/.test(id ?? "") : id) {
      throw new Error("Digest holds require a native session key");
    }
    hold = {
      target: { lane, sessionID: id },
      release: Promise.withResolvers<void>(),
      pending: false,
    };
  }

  async function forward(request: Request, exchange: () => Promise<Response>) {
    const current = hold;
    if (!current || current.path || !matches(kind, current.target, request)) {
      return await exchange();
    }
    current.path = new URL(request.url).pathname;
    const response = await exchange();
    const signal = request.signal;
    const aborted = Promise.withResolvers<void>();
    const abort = () => aborted.resolve();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    current.pending = true;
    try {
      await Promise.race([current.release.promise, aborted.promise]);
      if (signal.aborted) {
        await response.body?.cancel();
        signal.throwIfAborted();
      }
      return response;
    } finally {
      current.pending = false;
      signal.removeEventListener("abort", abort);
    }
  }

  function observe() {
    return hold
      ? { lane: hold.target.lane, path: hold.path, pending: hold.pending }
      : null;
  }

  function release() {
    hold?.release.resolve();
    hold = undefined;
  }

  return { arm, forward, observe, release };
}

export function heldNativeLanes(
  native: BrowserNative,
  observe?: (url: URL) => void,
) {
  const gate = nativeResponseHold(native.kind);
  const proxy = serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      const url = new URL(request.url);
      const { pathname, search } = url;
      observe?.(url);
      return gate.forward(
        request,
        () =>
          fetch(new Request(new URL(pathname + search, native.url), request)),
      );
    },
  );
  resources().defer("release native-lane hold", gate.release);
  return {
    ...gate,
    port: proxy.addr.port,
    url: `http://127.0.0.1:${proxy.addr.port}`,
    // Exercise the attested native HTTP fallback rather than local digest SQL.
    harness: { db: join(native.root, "unreadable.db"), requestms: 90000 },
  };
}
