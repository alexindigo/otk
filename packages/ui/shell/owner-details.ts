// SPDX-License-Identifier: LGPL-3.0-only
import {
  acquireProviderInventory,
  createOwnerDetails,
  type ExecutionIndicator,
  type ServerResources,
} from "@otk/client";
import { createEffect, onCleanup } from "solid-js";
import { solidState } from "../state/binding.ts";
import { sidebarTime } from "../state/sidebar-time.ts";

/** Thin lifetime binding: inventory, projection and read admission stay in client. */
export function bindOwnerDetails(
  resources: ServerResources,
  server: () => string | undefined,
  owner: () => ExecutionIndicator | undefined,
  openSettings: () => void,
) {
  const target = (value: ExecutionIndicator) => {
    const id = server();
    const selected = id
      ? resources.providerTarget(id, undefined, value.instance ?? "host")
      : undefined;
    return id && selected ? { id, ...selected } : undefined;
  };
  const details = createOwnerDetails({
    factory: solidState,
    now: sidebarTime(30_000),
    acquire(value) {
      const selected = target(value);
      if (!selected) return;
      return acquireProviderInventory(
        selected.id,
        selected.key,
        resources.providerControls(
          selected.id,
          selected.scope,
          selected.unavailable,
        ),
        undefined,
        (listener) =>
          resources.observeProviders(
            selected.id,
            listener,
            selected.scope.instance,
          ),
      );
    },
    usage(value, refresh, signal) {
      const selected = target(value);
      if (!selected || selected.unavailable) {
        return Promise.reject(new Error("Usage unavailable"));
      }
      return resources.providerControls(selected.id, selected.scope).usage(
        refresh,
        signal,
      );
    },
  });
  createEffect(() => {
    const value = owner();
    return { value, scope: value ? target(value)?.key : undefined };
  }, ({ value, scope }) => details.update(value, scope));
  onCleanup(details.dispose);
  return {
    details,
    manage() {
      const value = owner();
      const selected = value ? target(value) : undefined;
      if (!selected || selected.unavailable) return;
      return () => {
        resources.chooseProviderInstance(
          selected.id,
          selected.scope.instance ?? "host",
        );
        openSettings();
      };
    },
  };
}
