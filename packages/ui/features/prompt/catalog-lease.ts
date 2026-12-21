// SPDX-License-Identifier: LGPL-3.0-only
import { createEffect, untrack } from "solid-js";
import {
  type DirectoryCatalogLease,
  resolveActiveDirectoryCatalog,
} from "@otk/client";
import type { PromptContext } from "../../registries/prompt.ts";

/** Track at feature creation; subscriptions may start only at prompt mount. */
export function bindPromptCatalogLease(
  ctx: PromptContext<"activeDirectoryCatalog" | "directoryCatalog" | "mount">,
  onChange: (lease: DirectoryCatalogLease | undefined) => void,
  track?: () => unknown,
) {
  const activeLease = () => resolveActiveDirectoryCatalog(ctx);
  let mounted = false;
  let subscribed: DirectoryCatalogLease | undefined;
  let stop: (() => void) | undefined;
  function bindLease(lease: DirectoryCatalogLease | undefined) {
    if (!mounted) return;
    if (lease !== subscribed) {
      stop?.();
      subscribed = lease;
      stop = lease?.subscribe(() => onChange(lease));
    }
    onChange(lease);
  }
  const syncLease = () => untrack(() => bindLease(activeLease()));
  createEffect(
    () => [activeLease(), track?.()] as const,
    ([lease]) => untrack(() => bindLease(lease)),
  );
  ctx.mount(() => {
    mounted = true;
    syncLease();
    return () => {
      mounted = false;
      stop?.();
      stop = undefined;
      subscribed = undefined;
    };
  });
  return { activeLease, syncLease };
}
