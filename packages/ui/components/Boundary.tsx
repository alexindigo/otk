// SPDX-License-Identifier: LGPL-3.0-only
import { boundaryElapsed, type BoundaryView, tokenCount } from "@otk/client";
import type { Block, Preferences } from "@otk/protocol";
import {
  createSignal,
  createUniqueId,
  type Element,
  onSettled,
  Show,
} from "solid-js";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import Blocks from "./Blocks.tsx";
import Clock from "./Clock.tsx";
import Disclosure, { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import DotRail from "./DotRail.tsx";
import TimeText from "./TimeText.tsx";
import UsageTokenCount from "./UsageTokenCount.tsx";
import type { LiveClock } from "./live-clock.ts";
import { observePreviewFit } from "./preview-fit.ts";
import { acquireViewport } from "./viewport.ts";
import { useVirtualViewport } from "./VirtualList.tsx";
import "./Boundary.css" with { type: "text" };

function BoundaryElapsed(props: { since: number; clock: LiveClock }) {
  onSettled(() => props.clock.retain());
  return <TimeText time={boundaryElapsed(props.since, props.clock.now())} />;
}

/** The observer publishes only overflow of the closed preview. More/Less has
 * one state owner, even though the preview remains visible when it is closed. */
function SummaryPreview(props: {
  key: string;
  blocks: Block[];
  live: boolean;
  prefs: Preferences;
  details(): Element;
}) {
  const identify = transcriptDisclosureIdentity();
  const more = useDisclosure("record", () =>
    identify({
      owner: `boundary:${props.key}:more`,
      generation: props.key,
    }), { prefs: () => ({ expandRecords: false }) });
  const bodyID = createUniqueId();
  const [overflows, setOverflows] = createSignal(false);
  let body!: HTMLDivElement;
  let content!: HTMLDivElement;
  const viewport = useVirtualViewport();
  onSettled(() => {
    const element = viewport?.element();
    if (!element) return;
    const lease = acquireViewport(element);
    const release = observePreviewFit(
      lease.owner,
      body,
      content,
      (overflow) => {
        if (!more.open()) setOverflows(overflow);
      },
    );
    return () => {
      release();
      lease.release();
    };
  });
  return (
    <>
      <div
        id={bodyID}
        ref={body}
        class={["otk-boundary-body", {
          "is-capped": !!viewport && !more.open(),
          "is-clipped": !more.open() && overflows(),
        }]}
      >
        <div ref={content} class="otk-boundary-summary">
          <Blocks
            blocks={props.blocks}
            streaming={props.live}
            conceal={props.prefs.conceal}
          />
        </div>
      </div>
      <BoundDisclosure
        kind="record"
        binding={more}
        variant="meta"
        indicator="chevron"
        controls={bodyID}
        class="otk-boundary-more"
        label={more.open() ? "Less" : "More"}
        hasContent={() => more.open() || overflows()}
        layout={({ trigger }) => (
          <div class="otk-boundary-footer">
            {trigger()}
            {props.details()}
          </div>
        )}
      />
    </>
  );
}

export default function Boundary(props: {
  view: BoundaryView;
  prefs: Preferences;
  clock?: LiveClock;
  workingLamp?: () => Element;
  failure?: Element;
  nativeRecord?: string;
  hasDetails(): boolean;
  details(hasSummary: boolean): Element;
  triggerRef?(element: HTMLButtonElement): void;
}) {
  const identify = transcriptDisclosureIdentity();
  const live = () => props.view.phase === "live";
  const rail = () => live() ? "running" : "idle";
  const detail = () =>
    props.view.phase === "failed" || live() ? undefined : props.view.detail;
  const hasContent = () => !!props.view.summary?.length || props.hasDetails();
  return (
    <section
      class="otk-boundary"
      data-boundary={props.view.key}
      data-phase={props.view.phase}
      data-current={String(props.view.current)}
      data-native-record={props.nativeRecord}
      aria-label={props.view.title}
    >
      <Disclosure
        kind="record"
        identity={identify({
          owner: `boundary:${props.view.key}`,
          generation: props.view.key,
        })}
        input={{
          category: props.view.compaction ? "compaction" : "record",
          prefs: () => props.prefs,
        }}
        variant="label"
        framed={hasContent()}
        label={props.view.title}
        accessibleLabel={props.view.title}
        labelContent={() => (
          <span
            class="otk-boundary-title otk-control-label"
            title={props.view.title}
          >
            {props.view.title}
          </span>
        )}
        class="otk-boundary-plate"
        hasContent={hasContent}
        triggerRef={props.triggerRef}
        lead={() => (
          <Show when={live()}>
            {props.workingLamp?.()}
          </Show>
        )}
        meta={() => (
          <Show
            when={detail() || (!live() && props.view.tokenRange) ||
              props.view.time !== undefined ||
              live() && props.clock && props.view.since !== undefined}
          >
            <span class="otk-boundary-meta">
              <Show when={!live() && props.view.tokenRange}>
                {(range) => (
                  <UsageTokenCount
                    reserveLabelSpace
                    count={tokenCount(range().from, "compact", range().to)}
                  />
                )}
              </Show>
              <Show when={detail()}>
                {(value) => (
                  <span
                    class="otk-boundary-detail otk-control-label"
                    title={value()}
                  >
                    {value()}
                  </span>
                )}
              </Show>
              <Show
                when={live() && props.clock && props.view.since !== undefined}
                fallback={
                  <Show when={!live() && props.view.time !== undefined}>
                    <Clock at={props.view.time!} />
                  </Show>
                }
              >
                <BoundaryElapsed
                  clock={props.clock!}
                  since={props.view.since!}
                />
              </Show>
            </span>
          </Show>
        )}
        layout={({ frame, trigger, region }) => (
          <>
            <div class="otk-boundary-line" ref={frame}>
              <DotRail flow="end" fade state={rail()} />
              {trigger()}
              <DotRail flow="start" fade state={rail()} />
            </div>
            {props.failure}
            <Show when={hasContent()}>{region()}</Show>
          </>
        )}
      >
        {() => (
          <div class="otk-boundary-card">
            <Show
              when={props.view.summary?.length ? props.view.summary : undefined}
              fallback={props.details(false)}
            >
              {(blocks) => (
                <SummaryPreview
                  key={props.view.key}
                  blocks={blocks()}
                  live={live()}
                  prefs={props.prefs}
                  details={() => props.details(true)}
                />
              )}
            </Show>
          </div>
        )}
      </Disclosure>
    </section>
  );
}
