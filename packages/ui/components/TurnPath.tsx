// SPDX-License-Identifier: LGPL-3.0-only
import "./TurnPath.css" with { type: "text" };
import { type Element, Show, untrack } from "solid-js";
import type { ActionControl } from "@otk/client";
import ActionButton from "./ActionButton.tsx";
import { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import type { TurnPathKind, TurnPathStop } from "./turn-path.ts";

function stopAction(run?: () => void): ActionControl {
  return {
    availability: () => ({ available: true }),
    subscribe: () => () => {},
    run: () => {
      run?.();
      return Promise.resolve({ kind: "shown" });
    },
  };
}

/** Structural spine row: left pin cell (continuous vertical hairline + shape
 * bead aligned to the first line) and right content column. */
export function TurnPathRow(props: {
  kind: TurnPathKind;
  stop?: TurnPathStop;
  first?: boolean;
  last?: boolean;
  open?: boolean;
  onBeadClick?(): void;
  onEscape?(): void;
  children: Element;
}): Element {
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && props.open && props.onEscape) {
      event.preventDefault();
      event.stopPropagation();
      props.onEscape();
    }
  };
  return (
    <div
      class={[
        "otk-turn-path-row",
        props.stop ? `is-${props.kind}` : "is-aligned",
        {
          "is-first": props.first,
          "is-last": props.last,
          "is-open": props.open,
        },
      ]}
      data-turn-path-kind={props.stop ? props.kind : undefined}
      data-turn-path-stop={props.stop?.id}
      onKeyDown={onKeyDown}
    >
      <Show when={props.stop}>
        {(stop) => (
          <div class="otk-turn-path-pin">
            <ActionButton
              class="otk-turn-path-bead"
              label={stop().preview}
              tooltip={stop().preview}
              action={stopAction(props.onBeadClick)}
            >
              <span
                class={["otk-turn-path-mark", `is-${props.kind}`]}
                aria-hidden="true"
              />
            </ActionButton>
          </div>
        )}
      </Show>
      <div class="otk-turn-path-body">{untrack(() => props.children)}</div>
    </div>
  );
}

/** Expandable Variant C chip stop (tool call or completion milestone): clicking
 * either its bead or its pill chip unfolds one compact inline detail line
 * below it; pressing Escape or clicking again folds it away. */
export function TurnPathChipStop(props: {
  stop: TurnPathStop;
  first?: boolean;
  last?: boolean;
  toggleClass?: string;
  onOpenChild?(id: string): void;
}): Element {
  const identify = transcriptDisclosureIdentity();
  const binding = useDisclosure(
    "turnPathStop",
    () => identify({ owner: props.stop.id }),
  );
  const hasDetail = () => !!props.stop.detail;
  return (
    <BoundDisclosure
      kind="turnPathStop"
      binding={binding}
      variant="pill"
      indicator="chevron"
      class={["otk-turn-path-chip", props.toggleClass].filter(Boolean).join(
        " ",
      )}
      label={props.stop.label}
      labelContent={() => (
        <span
          class={["otk-turn-path-chip-text", {
            "is-finish": props.stop.kind === "finish",
          }]}
        >
          {props.stop.label}
        </span>
      )}
      tooltip={props.stop.preview}
      hasContent={hasDetail}
      layout={({ trigger, region, open, frame }) => (
        <TurnPathRow
          kind={props.stop.kind}
          stop={props.stop}
          first={props.first}
          last={props.last}
          open={open()}
          onBeadClick={() => {
            if (hasDetail()) void binding.set(!open());
          }}
          onEscape={() => void binding.set(false)}
        >
          <div class="otk-turn-path-chip-frame" ref={frame}>
            {trigger()}
            {region()}
          </div>
        </TurnPathRow>
      )}
    >
      {() => (
        <div class="otk-turn-path-note">
          <span class="otk-turn-path-note-text">{props.stop.detail}</span>
          <Show when={props.stop.childSessionID && props.onOpenChild}>
            <ActionButton
              class="otk-turn-path-note-link"
              tooltip="Open helper - view this helper session."
              action={stopAction(() =>
                props.onOpenChild?.(props.stop.childSessionID!)
              )}
            >
              <span class="otk-control-label">Open helper</span>
            </ActionButton>
          </Show>
        </div>
      )}
    </BoundDisclosure>
  );
}

/** Variant C completion milestone rendered between replies in the transcript
 * flow, aligned to the exact same left spine column as assistant replies. */
export function TurnPathMilestone(props: {
  groupKey: string;
  members: readonly string[];
  stop: TurnPathStop;
  onOpenChild?(id: string): void;
}): Element {
  return (
    <section
      class="otk-turn-path otk-turn-path-milestone"
      data-background-interval={props.groupKey}
      data-count={props.members.length}
      data-record-members={JSON.stringify(props.members)}
    >
      <TurnPathChipStop
        stop={props.stop}
        toggleClass="otk-record-group-toggle"
        onOpenChild={props.onOpenChild}
      />
    </section>
  );
}

export default function TurnPath(props: { children: Element }): Element {
  return <div class="otk-turn-path">{props.children}</div>;
}
