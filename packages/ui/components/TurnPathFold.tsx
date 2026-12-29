// SPDX-License-Identifier: LGPL-3.0-only
import "./TurnPathFold.css" with { type: "text" };
import { createMemo, type Element, For, Show } from "solid-js";
import {
  countLabel,
  elapsed,
  formatFoldDurationTooltip,
  type SilentTurnFold,
  silentTurnFoldLabel,
  stepFoldLabel,
  type TurnPathBadge,
  UNKNOWN_TIME,
  usageCost,
} from "@otk/client";
import {
  sourceRegion,
  transcriptDisclosureIdentity,
} from "../features/transcript-context.tsx";
import { FootstepsIcon } from "./ChromeIcons.tsx";
import Clock, { clockText, useClockDay } from "./Clock.tsx";
import { isKnownClockInstant } from "./clock-day.ts";
import { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import TimeText from "./TimeText.tsx";
import { tooltip } from "./tooltip.ts";
import { TurnPathFoldPin, TurnPathMark } from "./TurnPath.tsx";
import { summarizeTurnStepStops } from "./turn-path-collapse.ts";
import { formatTurnPathTiming, type TurnPathStop } from "./turn-path.ts";

function FoldBadges(props: {
  badges: readonly TurnPathBadge[];
  trailing?: boolean;
}): Element {
  return (
    <span
      class={["otk-turn-path-fold-badges", {
        "is-trailing": props.trailing,
      }]}
    >
      <For each={props.badges} keyed={(badge) => badge.kind}>
        {(badge) => (
          <span
            class="otk-turn-path-fold-badge"
            role="img"
            aria-label={badge().label}
            {...tooltip(badge().tooltip)}
          >
            <TurnPathMark kind={badge().kind} inline />
            <span>x {badge().count}</span>
          </span>
        )}
      </For>
    </span>
  );
}

function TurnPathFoldDisclosure(props: {
  kind: "turnPathFold" | "turnPathTurn";
  owner: string;
  title: string;
  stepsCount?: number;
  messageIDs?: readonly string[];
  startedAt?: number;
  errors?: number;
  durationMs?: number;
  showDuration?: boolean;
  cost?: number;
  badges: readonly TurnPathBadge[];
  connectAbove: boolean;
  connectBelow: boolean;
  children: () => Element;
}): Element {
  const identify = transcriptDisclosureIdentity();
  const binding = useDisclosure(
    props.kind,
    () => identify({ owner: props.owner }),
  );
  const outer = props.kind === "turnPathFold";
  const firstSource = sourceRegion(() => props.messageIDs?.[0] ?? "");
  const lastSource = sourceRegion(() => props.messageIDs?.at(-1) ?? "");
  const hasStepsLead = () => props.stepsCount !== undefined;
  const today = useClockDay();
  const hoverTiming = () =>
    formatTurnPathTiming(
      props.startedAt,
      props.durationMs,
      (at) => clockText(at, false, today?.()),
    );
  const durationTooltip = () =>
    formatFoldDurationTooltip(props.title, props.durationMs, hoverTiming());
  const hasTrailingFacts = () =>
    Boolean(props.errors) || props.cost !== undefined;
  let button: HTMLButtonElement | undefined;

  function closeOnEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.defaultPrevented || !binding.open()) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    button?.focus({ preventScroll: true });
    void binding.set(false);
  }
  return (
    <BoundDisclosure
      kind={props.kind}
      binding={binding}
      variant="card"
      hideChevron
      class="otk-turn-path-fold-toggle"
      label={props.title}
      accessibleLabel={props.title}
      tooltip={durationTooltip()}
      hasContent={() => true}
      triggerRef={(element) => {
        button = element;
        lastSource(element);
      }}
      lead={() => (
        <TurnPathFoldPin
          large={outer}
          open={binding.open()}
          connectAbove={props.connectAbove}
          connectBelow={props.connectBelow || binding.open()}
          tooltip={durationTooltip()}
          hoverTiming={hoverTiming()}
          before={hasStepsLead()
            ? () => (
              <span
                class="otk-turn-path-fold-steps"
                {...tooltip(durationTooltip())}
              >
                <FootstepsIcon class="otk-turn-path-fold-icon" />
                <span>{props.stepsCount}</span>
              </span>
            )
            : undefined}
        />
      )}
      labelContent={() =>
        hasStepsLead()
          ? (
            <span class="otk-turn-path-fold-row">
              <span
                class="otk-turn-path-fold-steps is-inline"
                aria-hidden="true"
                {...tooltip(durationTooltip())}
              >
                <FootstepsIcon class="otk-turn-path-fold-icon" />
                <span>{props.stepsCount}</span>
              </span>
              <FoldBadges badges={props.badges} />
            </span>
          )
          : (
            <span class="otk-turn-path-fold-facts">
              <span class="otk-turn-path-fold-fact is-title">
                {props.title}
              </span>
              <Show
                when={isKnownClockInstant(props.startedAt) && props.startedAt}
              >
                {(at) => (
                  <span class="otk-turn-path-fold-fact">
                    <Clock at={at()} />
                  </span>
                )}
              </Show>
              <Show when={props.errors}>
                {(errors) => (
                  <span class="otk-turn-path-fold-fact is-error">
                    <TurnPathMark kind="error" />
                    {countLabel(errors(), "error")}
                  </span>
                )}
              </Show>
              <Show when={props.durationMs !== undefined || props.showDuration}>
                <span class="otk-turn-path-fold-fact">
                  <Show
                    when={props.durationMs !== undefined}
                    fallback={UNKNOWN_TIME}
                  >
                    <TimeText time={elapsed(props.durationMs!)} />
                  </Show>
                </span>
              </Show>
              <Show when={props.cost !== undefined}>
                <span class="otk-turn-path-fold-fact">
                  {usageCost(props.cost!)}
                </span>
              </Show>
            </span>
          )}
      meta={hasStepsLead()
        ? hasTrailingFacts()
          ? () => (
            <span class="otk-turn-path-fold-facts is-trailing">
              <Show when={props.errors}>
                {(errors) => (
                  <span class="otk-turn-path-fold-fact is-error">
                    <TurnPathMark kind="error" />
                    {countLabel(errors(), "error")}
                  </span>
                )}
              </Show>
              <Show when={props.cost !== undefined}>
                <span class="otk-turn-path-fold-fact">
                  {usageCost(props.cost!)}
                </span>
              </Show>
            </span>
          )
          : undefined
        : () => <FoldBadges badges={props.badges} trailing />}
      cardLayers={outer
        ? () => (
          <>
            <span class="otk-turn-path-fold-layer" />
            <span class="otk-turn-path-fold-layer" />
          </>
        )
        : undefined}
      layout={({ trigger, region, open, frame }) => (
        <div
          class={[
            "otk-turn-path-fold-frame",
            outer ? "otk-turn-path-fold" : "otk-turn-path-fold-turn",
            {
              "has-tail-gap": !props.connectBelow && !open(),
            },
          ]}
          ref={(element) => {
            frame(element);
            firstSource(element);
          }}
          onKeyDown={closeOnEscape}
        >
          {trigger()}
          {region()}
        </div>
      )}
    >
      {() => props.children()}
    </BoundDisclosure>
  );
}

export function TurnPathStepFold(props: {
  owner: string;
  stops: readonly TurnPathStop[];
  connectAbove: boolean;
  connectBelow: boolean;
  children: () => Element;
}): Element {
  const summary = createMemo(() => summarizeTurnStepStops(props.stops));
  return (
    <TurnPathFoldDisclosure
      kind="turnPathTurn"
      owner={props.owner}
      title={stepFoldLabel(summary().count)}
      stepsCount={summary().count}
      startedAt={summary().startedAt}
      durationMs={summary().durationMs}
      badges={summary().badges}
      connectAbove={props.connectAbove}
      connectBelow={props.connectBelow}
    >
      {props.children}
    </TurnPathFoldDisclosure>
  );
}

export default function TurnPathFold(props: {
  fold: SilentTurnFold;
  messageIDs: readonly string[];
  connectAbove: boolean;
  connectBelow: boolean;
  showCost: boolean;
  renderRow(rowKey: string): Element;
}): Element {
  return (
    <TurnPathFoldDisclosure
      kind="turnPathFold"
      owner={props.fold.key}
      title={silentTurnFoldLabel(props.fold.turns.length)}
      stepsCount={props.fold.turns.length}
      messageIDs={props.messageIDs}
      startedAt={props.fold.startedAt}
      errors={props.fold.errors}
      durationMs={props.fold.durationMs}
      cost={props.showCost ? props.fold.cost : undefined}
      badges={props.fold.badges}
      connectAbove={props.connectAbove}
      connectBelow={props.connectBelow}
    >
      {() => (
        <For each={props.fold.turns} keyed={(turn) => turn.key}>
          {(turn, index) => (
            <TurnPathFoldDisclosure
              kind="turnPathTurn"
              owner={turn().key}
              title={`Turn ${index() + 1}`}
              startedAt={turn().startedAt}
              errors={turn().errors}
              durationMs={turn().durationMs}
              showDuration
              badges={turn().badges}
              connectAbove
              connectBelow={props.connectBelow ||
                index() + 1 < props.fold.turns.length}
            >
              {() => (
                <For each={turn().rowKeys}>
                  {(key) => props.renderRow(key)}
                </For>
              )}
            </TurnPathFoldDisclosure>
          )}
        </For>
      )}
    </TurnPathFoldDisclosure>
  );
}
