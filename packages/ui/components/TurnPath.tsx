// SPDX-License-Identifier: LGPL-3.0-only
import "./TurnPath.css" with { type: "text" };
import { type Element, For, Match, Show, Switch, untrack } from "solid-js";
import { type ActionControl, metaList } from "@otk/client";
import ActionButton from "./ActionButton.tsx";
import {
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldXIcon,
  SkillIcon,
} from "./ChromeIcons.tsx";
import { clockText, useClockDay } from "./Clock.tsx";
import { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import {
  formatTurnPathTiming,
  type TurnPathKind,
  type TurnPathSkill,
  type TurnPathStop,
} from "./turn-path.ts";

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

function StopGlyph(props: { kind: TurnPathKind }): Element {
  return (
    <Switch>
      <Match when={props.kind === "skill"}>
        <SkillIcon />
      </Match>
      <Match when={props.kind === "permission-allowed"}>
        <ShieldCheckIcon />
      </Match>
      <Match when={props.kind === "permission-rejected"}>
        <ShieldXIcon />
      </Match>
      <Match when={props.kind === "permission-pending"}>
        <ShieldAlertIcon />
      </Match>
      <Match when={props.kind === "error"}>
        <svg
          class="otk-turn-path-error-glyph"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
          aria-hidden="true"
        >
          <path d="M8 3.5v5.5m0 3.25v.25" />
        </svg>
      </Match>
    </Switch>
  );
}

/** Structural spine row: left pin cell (continuous 1px light-grey vertical
 * hairline + shape/shield bead aligned to the first line) and right content column. */
export function TurnPathRow(props: {
  kind: TurnPathKind;
  stop?: TurnPathStop;
  first?: boolean;
  last?: boolean;
  open?: boolean;
  /** Keep a continuous pass-through rail on an aligned row without a bead. */
  rail?: boolean;
  /** Extend the row's bottom padding so the vertical rail bridges inter-row gaps. */
  tailGap?: "message" | "milestone";
  onBeadClick?(): void;
  onEscape?(): void;
  children: Element;
}): Element {
  const today = useClockDay();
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
          "is-tail-message": props.tailGap === "message",
          "is-tail-milestone": props.tailGap === "milestone",
        },
      ]}
      data-turn-path-kind={props.stop ? props.kind : undefined}
      data-turn-path-stop={props.stop?.id}
      onKeyDown={onKeyDown}
    >
      <Show
        when={props.stop}
        fallback={
          <Show when={props.rail}>
            <div class="otk-turn-path-pin is-passthrough" aria-hidden="true" />
          </Show>
        }
      >
        {(stop) => {
          const timing = () =>
            formatTurnPathTiming(
              stop().startedAt,
              stop().durationMs,
              (at) => clockText(at, false, today?.()),
            );
          const tooltipText = () => metaList([stop().preview, timing()]);
          return (
            <div class="otk-turn-path-pin">
              <ActionButton
                class="otk-turn-path-bead"
                label={tooltipText()}
                tooltip={tooltipText()}
                action={stopAction(props.onBeadClick)}
              >
                <span
                  class={["otk-turn-path-mark", `is-${props.kind}`]}
                  aria-hidden="true"
                >
                  <StopGlyph kind={props.kind} />
                </span>
              </ActionButton>
              <Show when={timing()}>
                {(text) => (
                  <span class="otk-turn-path-hover-time" aria-hidden="true">
                    {text()}
                  </span>
                )}
              </Show>
            </div>
          );
        }}
      </Show>
      <div class="otk-turn-path-body">{untrack(() => props.children)}</div>
    </div>
  );
}

/** Expandable Variant C chip stop (tool call, permission decision, or completion
 * milestone): clicking either its bead or its pill chip unfolds one compact
 * inline detail line below it; pressing Escape or clicking again folds it away. */
export function TurnPathChipStop(props: {
  stop: TurnPathStop;
  first?: boolean;
  last?: boolean;
  tailGap?: "message" | "milestone";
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
          tailGap={props.tailGap}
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

/** Dedicated Variant C skill-loading stop: yellow hammer+wrench icon on the
 * spine with a quiet "Load skill" prefix and direct link button opening the
 * skill preview view (no pill box, chevron, or inline expander). */
export function TurnPathSkillStop(props: {
  stop: TurnPathStop;
  first?: boolean;
  last?: boolean;
  tailGap?: "message" | "milestone";
  onOpenSkill?(skill: TurnPathSkill): void;
}): Element {
  const open = () => {
    if (props.stop.skill) props.onOpenSkill?.(props.stop.skill);
  };
  return (
    <TurnPathRow
      kind="skill"
      stop={props.stop}
      first={props.first}
      last={props.last}
      tailGap={props.tailGap}
      onBeadClick={open}
    >
      <div class="otk-turn-path-skill-row">
        <span class="otk-turn-path-skill-prefix">Load skill</span>
        <ActionButton
          class="otk-turn-path-skill-link"
          tooltip={`Load skill ${props.stop.label} - open skill view.`}
          action={stopAction(open)}
        >
          <span class="otk-control-label">{props.stop.label}</span>
        </ActionButton>
      </div>
    </TurnPathRow>
  );
}

/** Variant C interval stops (completion milestone or permission shields)
 * rendered inside the interval's stable ActivityGroup frame, aligned to the
 * exact same left spine column as assistant replies. */
export function TurnPathInterval(props: {
  stops: readonly TurnPathStop[];
  connectAbove?: boolean;
  connectBelow?: boolean;
  onOpenChild?(id: string): void;
}): Element {
  return (
    <div
      class={["otk-turn-path otk-turn-path-milestone", {
        "has-turn-path-below": props.connectBelow,
      }]}
    >
      <For each={props.stops} keyed={(stop) => stop.id}>
        {(stop, index) => (
          <TurnPathChipStop
            stop={stop()}
            first={!props.connectAbove && index() === 0}
            last={!props.connectBelow && index() === props.stops.length - 1}
            tailGap={props.connectBelow && index() === props.stops.length - 1
              ? "milestone"
              : undefined}
            toggleClass="otk-record-group-toggle"
            onOpenChild={props.onOpenChild}
          />
        )}
      </For>
    </div>
  );
}

/** Quiet muted italic placeholder for tool-only assistant turns with no prose. */
export function TurnPathEmpty(): Element {
  return <p class="otk-turn-path-empty">No text beyond tool calls.</p>;
}

export default function TurnPath(props: { children: Element }): Element {
  return <div class="otk-turn-path">{props.children}</div>;
}
