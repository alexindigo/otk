// SPDX-License-Identifier: LGPL-3.0-only
import { For } from "solid-js";
import { useUiRegistries } from "../registries/context.tsx";
import type { CapabilityName } from "@otk/protocol";
/** The shell mounts registered location-level surfaces without owning their logic. */
export default function GlobalSurfaces(
  props: { available(capability: CapabilityName): boolean },
) {
  const { global } = useUiRegistries();
  return (
    <For
      each={global.available((capability) => props.available(capability))}
      keyed={(definition) => definition.id}
    >
      {(definition) => {
        const Component = definition().component;
        return <Component />;
      }}
    </For>
  );
}
