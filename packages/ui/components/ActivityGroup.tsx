// SPDX-License-Identifier: LGPL-3.0-only
import "./tools/ToolFrame.css" with { type: "text" };
import "./ActivityGroup.css" with { type: "text" };
import { createMemo, type Element, Show } from "solid-js";
import type { ActivityGroup as Group } from "@otk/client";
import { TreeNode } from "./Tree.tsx";
import EntityPill from "./EntityPill.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { scopedEntityFacts } from "../entity-facts.ts";
import type { Preferences } from "@otk/protocol";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import { activityTimeRange } from "./activity-time.ts";
import ChromeMeta, { metaList } from "./ChromeMeta.tsx";
import { clockRangeText, clockTitle, useClockDay } from "./Clock.tsx";
import ContentSlot from "./ContentSlot.tsx";
import { ActivityIcon } from "./ChromeIcons.tsx";
import RecordRow from "./RecordRow.tsx";
import type { FittedAction } from "./FittedActions.tsx";
import { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import { useRecordKindsRegion } from "./RecordKinds.tsx";
import {
  activityGroupDirectOutgoing,
  activityGroupDisclosure,
  activityGroupHasContent,
  activityGroupRenderable,
} from "./activity-group.ts";

/** The same disclosure frame serves spans and their identical-record groups. */
export default function ActivityGroup(props: {
  group: Group;
  prefs: Preferences;
  onOpenChild?(id: string): void;
  body(): Element;
  breakouts?(): Element;
  label?(open: () => boolean): Element;
  status?(open: () => boolean): Element;
  actions?(open: () => boolean): readonly FittedAction[];
  meta?(): Element;
  icon?(): Element;
  collapsible?: boolean;
  hasContent?(): boolean;
  disclosureKind?: "revert";
  failed?: boolean;
  /** The transcript window has already admitted this frame. */
  admitted?: true;
  /** Whether the optional Variant C spine view replaces the disclosure tree. */
  spineActive?: boolean;
  /** Optional Variant C spine view rendered once while spineActive is true. */
  spine?(): Element;
}): Element {
  const today = useClockDay();
  const session = useOptionalSessionPorts();
  const identify = transcriptDisclosureIdentity();
  const descriptor = () =>
    activityGroupDisclosure(
      props.group,
      () => props.prefs,
      props.disclosureKind,
    );
  const kind = () => descriptor().kind;
  const identity = () => identify({ owner: props.group.key });
  const binding = useDisclosure(kind, identity, () => descriptor().input);
  const { open } = binding;
  const recordKinds = useRecordKindsRegion();
  const hasContent = () =>
    props.hasContent?.() ?? activityGroupHasContent(props.group);
  const title = () =>
    props.group.silent ? "Completion details" : props.group.title || "Details";
  const art = () => props.icon?.() ?? <ActivityIcon />;
  const statusFactory = createMemo(() => props.status);
  const status = createMemo(() => {
    const render = statusFactory();
    return render ? () => render(open) : undefined;
  });
  const trail = () => (
    <RecordRow
      intrinsic
      failed={props.failed}
      outgoing={props.group.direction === "outgoing"}
      status={status()}
      actions={props.actions?.(open)}
    >
      <Show when={props.group.entity}>
        {(entity) => (
          <EntityPill
            label={entity().label}
            facts={scopedEntityFacts(session, entity())}
            onOpenChild={props.onOpenChild}
          />
        )}
      </Show>
      <Show when={props.group.child}>
        {(child) => (
          <EntityPill
            label={child().label}
            facts={scopedEntityFacts(session, child())}
            onOpenChild={props.onOpenChild}
            helper={props.group.category === "delegation"}
            retainSession={session?.retainSessionReference}
          />
        )}
      </Show>
      <ContentSlot content={props.meta} />
    </RecordRow>
  );
  const heading = () => (
    <Show
      when={props.label}
      keyed
      fallback={
        <>
          <Show
            when={props.group.interval}
            fallback={
              <ChromeMeta class="otk-control-label">
                {props.group.silent ? "Completion details" : props.group.title}
              </ChromeMeta>
            }
          >
            <ChromeMeta class="otk-control-label">
              {metaList([
                props.group.silent ? "Completion details" : props.group.title,
                props.group.failureTitle,
              ]) || "Details"}
            </ChromeMeta>
          </Show>
          <Show when={props.group.detail}>
            <span
              class="otk-tool-brief otk-control-label"
              title={props.group.detail}
            >
              {props.group.detail}
            </span>
          </Show>
          <Show when={props.group.count}>
            <ChromeMeta class="otk-record-group-count">
              {props.group.count}
            </ChromeMeta>
          </Show>
          <Show when={props.group.time}>
            {(time) => (
              <ChromeMeta
                class="otk-record-group-time"
                title={activityTimeRange(time(), clockTitle)}
              >
                {clockRangeText(time().first, time().last, today?.())}
              </ChromeMeta>
            )}
          </Show>
        </>
      }
    >
      {(label) => label(open)}
    </Show>
  );
  const breakouts = () => !!props.group.breakouts?.length;
  const rowHeading = { class: "otk-record-group-heading" };
  const outgoing = () => props.group.direction === "outgoing";
  const directOutgoing = () => activityGroupDirectOutgoing(props.group);
  const hasSpine = () => !outgoing() && !!props.spineActive && !!props.spine;
  return (
    <Show
      when={activityGroupRenderable(
        props.group,
        () => binding,
        props,
      )}
    >
      <section
        class={["otk-tool-line otk-record-group", {
          "is-interval": props.group.interval && !hasSpine(),
          "is-outgoing": outgoing(),
        }]}
        data-background-interval={props.group.interval
          ? props.group.key
          : undefined}
        data-count={props.group.members.length}
        data-record-members={JSON.stringify(props.group.members)}
      >
        <Show
          when={hasSpine()}
          fallback={
            <Show
              when={directOutgoing()}
              fallback={
                <Show
                  when={props.group.interval || props.group.title ||
                    props.group.silent}
                  fallback={<ContentSlot content={props.breakouts} />}
                >
                  <Show
                    when={props.collapsible !== false}
                    fallback={
                      <TreeNode
                        class="otk-activity-group"
                        heading={rowHeading}
                        outgoing={outgoing()}
                        node={art}
                        header={heading}
                        trail={trail}
                      />
                    }
                  >
                    <BoundDisclosure
                      tooltip="Activity - show or hide this group's activity records."
                      kind={kind()}
                      binding={binding}
                      variant="label"
                      class="otk-tool-toggle otk-record-group-toggle"
                      label={title()}
                      labelContent={heading}
                      lead={art}
                      hasContent={hasContent}
                      regionId={props.meta ? recordKinds?.id : undefined}
                      regionLabel={props.meta ? recordKinds?.label : undefined}
                      layout={({ trigger, region, open, frame }) => (
                        <TreeNode
                          class="otk-activity-group has-disclosure"
                          heading={rowHeading}
                          ref={frame}
                          trigger={{ variant: "span", element: trigger }}
                          outgoing={outgoing()}
                          branch={open() ? "open" : "closed"}
                          bodyVisible={open() || breakouts()}
                          trail={props.meta || props.group.entity ||
                              props.group.child || props.actions ||
                              props.status || props.failed
                            ? trail
                            : undefined}
                          region={() => (
                            <>
                              {region()}
                              <Show when={!open()}>
                                <ContentSlot content={props.breakouts} />
                              </Show>
                            </>
                          )}
                        />
                      )}
                    >
                      {() => props.body()}
                    </BoundDisclosure>
                  </Show>
                </Show>
              }
            >
              <ContentSlot content={props.body} />
            </Show>
          }
        >
          <ContentSlot content={props.spine} />
        </Show>
      </section>
    </Show>
  );
}
