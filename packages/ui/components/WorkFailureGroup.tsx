// SPDX-License-Identifier: LGPL-3.0-only
import { workFailureFeedback } from "@otk/client";
import { type Element, For } from "solid-js";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import Disclosure, { type DisclosureProps } from "./Disclosure.tsx";
import FailureSignal from "./FailureSignal.tsx";
import FeedbackStatus from "./FeedbackStatus.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import type { WorkRun } from "./work-log.ts";
import "./WorkFailureGroup.css" with { type: "text" };

/** A single caption and fold contract; the containing surface supplies the records. */
export default function WorkFailureGroup(props: {
  run: WorkRun;
  failure: NonNullable<WorkRun["repeatedFailure"]>;
  layout: NonNullable<DisclosureProps["layout"]>;
  lead?: DisclosureProps["lead"];
  children: Element;
}): Element {
  const identify = transcriptDisclosureIdentity();
  return (
    <Disclosure
      kind="activity"
      identity={identify({ owner: props.run.key })}
      input={{ category: "work" }}
      variant="label"
      tone="danger"
      label={props.failure.summary}
      accessibleLabel={props.failure.caption}
      tooltip={`${props.failure.caption} - show or hide the individual failures.`}
      meta={() => (
        <span class="otk-work-failure-multiplier">
          {props.failure.multiplier}
        </span>
      )}
      lead={props.lead}
      hasContent={() => props.failure.occurrences.length > 0}
      layout={props.layout}
    >
      {() => props.children}
    </Disclosure>
  );
}

export function InlineWorkFailureGroup(props: {
  run: WorkRun;
  failure: NonNullable<WorkRun["repeatedFailure"]>;
  action: Element;
  signal?: boolean;
}): Element {
  return (
    <WorkFailureGroup
      run={props.run}
      failure={props.failure}
      layout={({ trigger, region, frame }) => (
        <div class="otk-work-failure-group otk-disclosure-layout" ref={frame}>
          <FailureSignal
            as="div"
            class="otk-work-failure-summary"
            placement="gutter"
            enabled={props.signal}
            announcement={{
              role: "alert",
              "aria-atomic": "true",
              "aria-label": props.failure.caption,
            }}
          >
            {trigger()}
            {props.action}
          </FailureSignal>
          <FeedbackStatus
            feedback={workFailureFeedback(props.run)}
            fullReason
            signal={false}
          />
          {region()}
        </div>
      )}
    >
      <ScrollRegion axis="y" class="otk-work-failure-occurrences">
        <For each={props.failure.occurrences} keyed={(failure) => failure.key}>
          {(failure) => (
            <FeedbackStatus
              feedback={workFailureFeedback(failure())}
              fullReason
            />
          )}
        </For>
      </ScrollRegion>
    </WorkFailureGroup>
  );
}
