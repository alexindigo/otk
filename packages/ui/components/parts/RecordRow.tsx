// SPDX-License-Identifier: LGPL-3.0-only
import "../tools/ToolFrame.css" with { type: "text" };
import { createMemo, Show } from "solid-js";
import type { ChildRef } from "@otk/protocol";
import type { PartProps } from "../../registries/renderers.ts";
import {
  transcriptDisclosureIdentity,
  useContentIdentity,
} from "../../features/transcript-context.tsx";
import Blocks from "../Blocks.tsx";
import { TreeItem, TreeNode } from "../Tree.tsx";
import Icon from "../Icon.tsx";
import {
  recordRowHeading,
  unknownPartHasPreview,
  unknownPartPreview,
  unknownPartSource,
} from "./unknown-part.ts";
import NativeSource from "./NativeSource.tsx";
import { RecordDetails, recordFailure } from "./RecordDetails.tsx";
import FailureContent from "../FailureContent.tsx";
import EntityPill from "../EntityPill.tsx";
import { useOptionalSessionPorts } from "../../registries/session.tsx";
import { scopedEntityFacts } from "../../entity-facts.ts";
import { BoundDisclosure, useDisclosure } from "../Disclosure.tsx";

export function RecordRow(props: PartProps): import("solid-js").Element {
  const session = useOptionalSessionPorts();
  const identity = useContentIdentity();
  const failure = () => recordFailure(props.part, identity, session);
  const activity = () =>
    props.part.kind === "external" ? props.part.activity : undefined;
  const identify = transcriptDisclosureIdentity();
  const input = () => ({
    category: activity()?.fold
      ? "record" as const
      : activity()?.category ?? "record" as const,
    prefs: () => props.prefs,
    required: props.row?.required,
  });
  const choice = useDisclosure("record", identify, input);
  const reference = () => unknownPartSource(props.part);
  const name = () =>
    props.part.kind === "external"
      ? props.part.name
      : props.part.kind === "unknown"
      ? props.part.label || props.part.kind
      : props.part.kind;
  const details = () =>
    !!(props.recordTime !== undefined || activity()?.state ||
      activity()?.body?.length ||
      activity()?.parameters?.length || unknownPartHasPreview(props.part) ||
      reference() || props.row?.extra);
  const expanded = () => details() && choice.open();
  const preview = createMemo(() =>
    expanded() ? unknownPartPreview(props.part) : undefined
  );
  const headingFacts = () =>
    recordRowHeading(
      props.part,
      `Unsupported part: ${name()}`,
      props.row?.label,
    );
  const label = () => headingFacts().label;
  // A state already presented by the heading or a parameter is not repeated.
  const state = () => {
    const value = activity()?.state?.label;
    return value && value !== label() &&
        !activity()?.parameters?.some((p) => p.value === value)
      ? value
      : undefined;
  };
  const child = (ref: ChildRef) => (
    <EntityPill
      label={ref.label}
      facts={scopedEntityFacts(session, ref)}
      helper={activity()?.category === "delegation"}
      retainSession={session?.retainSessionReference}
    />
  );
  const heading = () => (
    <>
      <span class="otk-tool-brief otk-control-label" title={label()}>
        {label()}
      </span>
      <Show
        when={headingFacts().detail &&
          headingFacts().detail !== failure()?.reason}
      >
        <span
          class="otk-tool-brief otk-control-label"
          title={headingFacts().detail}
        >
          {headingFacts().detail}
        </span>
      </Show>
    </>
  );
  const hasSource = () => !!(preview() || reference());
  return (
    <Show
      when={!activity() ? failure() : undefined}
      fallback={
        <section
          class={["otk-tool-line otk-native-record", {
            "is-error": activity()?.tone === "error",
            "is-open": !!expanded(),
          }]}
          data-native-record={name()}
          data-activity-state={activity()?.state?.key}
        >
          <BoundDisclosure
            tooltip="Agent record - show or hide its raw content and metadata."
            kind="record"
            binding={choice}
            variant="label"
            tone={props.row?.tone}
            class="otk-tool-toggle"
            lead={() => (
              <Show when={activity()?.icon?.name === "warning"}>
                <span
                  class="otk-tool-icon"
                  role="img"
                  aria-label={activity()?.icon?.label ?? "Warning"}
                >
                  <Icon size="compact">
                    <path d="M12 3 2 21h20L12 3Z" />
                    <path d="M12 9v5m0 3v.01" />
                  </Icon>
                </span>
              </Show>
            )}
            label={label()}
            accessibleLabel={label()}
            labelContent={props.row ? undefined : heading}
            hasContent={details}
            layout={({ trigger, region, open, frame }) => (
              <TreeNode
                class="otk-tool-row"
                heading={{ class: "otk-tool-state" }}
                ref={frame}
                trigger={{
                  variant: props.row?.fullLabel ? "full" : "span",
                  element: trigger,
                  hasBox: details,
                }}
                outgoing={activity()?.direction === "outgoing"
                  ? true
                  : undefined}
                bodyVisible={open()}
                region={region}
                detail={props.row?.detail}
                feedbackGutter={activity()?.direction !== "outgoing"}
                feedback={failure()
                  ? () => (
                    <FailureContent
                      placement="record"
                      subgrid={activity()?.direction !== "outgoing"}
                      failure={failure()!}
                      time={props.failureTime}
                    />
                  )
                  : undefined}
                trail={props.row?.trail ??
                  (activity()?.entity || activity()?.child
                    ? () => (
                      <header class="otk-tool-state otk-control-row">
                        <Show when={activity()?.entity}>
                          {(entity) => (
                            <EntityPill
                              label={entity().label}
                              facts={scopedEntityFacts(session, entity())}
                            />
                          )}
                        </Show>
                        <Show when={activity()?.child}>
                          {(ref) => child(ref())}
                        </Show>
                      </header>
                    )
                    : undefined)}
              />
            )}
          >
            {() => (
              <>
                <TreeItem last={!hasSource() && !props.row?.extra}>
                  <TreeNode
                    header={() => (
                      <div class="otk-tool-body">
                        <Show when={state()}>
                          {(value) => <p>{value()}</p>}
                        </Show>
                        <RecordDetails
                          time={props.recordTime}
                          parameters={activity()?.parameters}
                        />
                        <Show when={activity()?.body}>
                          {(body) => (
                            <Blocks
                              blocks={body()}
                              conceal={props.prefs.conceal}
                            />
                          )}
                        </Show>
                      </div>
                    )}
                  />
                </TreeItem>
                <Show when={hasSource()}>
                  <TreeItem last={!props.row?.extra}>
                    <NativeSource
                      reference={reference()}
                      preview={preview()}
                      prefs={props.prefs}
                    />
                  </TreeItem>
                </Show>
                {props.row?.extra?.()}
              </>
            )}
          </BoundDisclosure>
        </section>
      }
    >
      {(value) => (
        <section
          class="otk-native-record"
          data-native-record={name()}
          role={value().value.facts?.outcome === "unknown" ||
              value().value.facts?.outcome === "unavailable"
            ? "status"
            : "alert"}
        >
          <FailureContent failure={value()} time={props.failureTime} />
        </section>
      )}
    </Show>
  );
}
