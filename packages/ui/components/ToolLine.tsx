// SPDX-License-Identifier: LGPL-3.0-only
import { For, Show } from "solid-js";
import { isToolCallLive } from "@otk/client";
import type { ToolProps } from "../registries/renderers.ts";
import { useUiRegistries } from "../registries/context.tsx";
import ToolFrame from "./tools/ToolFrame.tsx";
import { usePathSemantics } from "./PathProvider.tsx";
import { TreeItem } from "./Tree.tsx";

/** Render a registered tool or the consumer-selected generic fallback. */
export default function ToolLine(props: ToolProps): import("solid-js").Element {
  const { tools } = useUiRegistries();
  const paths = usePathSemantics();
  const renderer = () => tools.resolve(props.call);
  const live = () => isToolCallLive(Boolean(props.turnLive), props.call);
  return (
    <ToolFrame
      call={props.call}
      live={live()}
      row={props.row}
      waiting={props.waiting}
      prefs={props.prefs}
      onOpenChild={props.onOpenChild}
      hasContent={() =>
        !!(renderer() || props.call.children?.length || props.call.collapsed)}
      presentation={tools.presentation(props.call, {
        directory: props.directory,
        paths: paths(),
        prefs: props.prefs,
      })}
      body={(hydrated) => {
        const call = hydrated ?? props.call;
        const resolved = tools.resolve(call);
        return (
          <Show when={resolved} keyed>
            {(Component) => (
              <Component
                {...props}
                call={call}
                live={isToolCallLive(Boolean(props.turnLive), call)}
              />
            )}
          </Show>
        );
      }}
      nested={props.call.children?.length || props.call.collapsed
        ? (after, hydrated) => {
          const children = (hydrated ?? props.call).children;
          if (!children?.length) return undefined;
          return (
            <For
              each={children}
              keyed={(call) => call.callID}
            >
              {(call) => (
                <TreeItem
                  last={!after &&
                    call().callID === children.at(-1)?.callID}
                >
                  <ToolLine
                    {...props}
                    call={call()}
                    row={undefined}
                    waiting={false}
                  />
                </TreeItem>
              )}
            </For>
          );
        }
        : undefined}
    />
  );
}
