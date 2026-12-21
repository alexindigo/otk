// SPDX-License-Identifier: LGPL-3.0-only
import { createMemo, For } from "solid-js";
import { location } from "./selection.ts";
import { nativeAttributes } from "./native-attributes.ts";
import Crumb, { type CrumbActions, type CrumbItem } from "./Crumb.tsx";
import { crumbRowPresentation } from "./crumb-presentation.ts";
import { ChevronDownIcon } from "./ChromeIcons.tsx";
import OverflowRow from "./OverflowRow.tsx";
import Menu from "./surface/Menu.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import "./CrumbRow.css" with { type: "text" };

/** Renders one ordered projection. Only OverflowRow measures and folds. */
export default function CrumbRow(props: {
  items: readonly CrumbItem[];
  actions: CrumbActions & {
    onVisible(keys: readonly string[]): readonly CrumbItem[];
  };
  task: string;
  feedbackID?: string;
}) {
  const row = createMemo(() => crumbRowPresentation(props.items));
  const folded = (keys: () => readonly string[]) => {
    let menu: PopoverControl | undefined;
    return (
      <div role="listitem">
        <Menu
          label={`More sessions in ${props.task}`}
          title={`More sessions in ${props.task}`}
          size="fit"
          triggerLabel={`${keys().length} more`}
          tooltip="More sessions in this task - idle sessions that didn't fit."
          triggerClass="otk-crumb-more"
          trigger={
            <>
              <span>{keys().length} more</span>
              <ChevronDownIcon />
            </>
          }
          control={(value) => menu = value}
          dismissOnAction={false}
        >
          <For
            each={props.items.filter((item) => keys().includes(item.key))}
            keyed={(item) => item.key}
          >
            {(item) => (
              <Crumb
                item={item()}
                actions={props.actions}
                menu
                onShown={() => menu?.close()}
              />
            )}
          </For>
        </Menu>
      </div>
    );
  };
  return (
    <div
      class="otk-trail otk-task-members"
      role="list"
      aria-label={`Sessions in ${props.task}`}
    >
      <OverflowRow<CrumbItem>
        intrinsic
        singleLine
        items={props.items}
        required={row().required}
        preserveTitle={row().current}
        reveal={row().editor ?? row().current}
        uncompacted={row().editor ? [row().editor!] : undefined}
        presented={props.actions.onVisible}
        measure={(item) => (
          <Crumb item={item()} actions={props.actions} measure="full" />
        )}
        compactMeasure={(item) => (
          <Crumb item={item()} actions={props.actions} measure="compact" />
        )}
        more={folded}
      >
        {(item, compact, scrolling) => {
          const waiting = () => {
            const row = item();
            if (!("waiting" in row)) return undefined;
            const phase = row.waiting.phase;
            return phase === "waiting" || phase === "creating"
              ? "pending"
              : phase;
          };
          const native = nativeAttributes(() =>
            location({
              class: "otk-task-member",
              value: "true",
              current: waiting() !== undefined && item().current,
            })
          );
          return (
            <div
              role="listitem"
              ref={native.ref}
              {...native.attributes}
              data-task-member={item().key}
              data-execution-waiting={waiting()}
            >
              <Crumb
                item={item()}
                actions={props.actions}
                compact={compact()}
                paged={scrolling()}
                feedbackID={props.feedbackID}
              />
            </div>
          );
        }}
      </OverflowRow>
    </div>
  );
}
