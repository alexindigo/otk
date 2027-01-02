// SPDX-License-Identifier: LGPL-3.0-only
import "./ToolFrame.css" with { type: "text" };
import { createMemo, type Element, Show } from "solid-js";
import type { Preferences, ToolCall } from "@otk/protocol";
import { errorFeedback, segmentTime, toolFailure } from "@otk/client";
import ActionButton from "../ActionButton.tsx";
import FeedbackStatus from "../FeedbackStatus.tsx";
import ActivityIndicator from "../ActivityIndicator.tsx";
import { ToolIcon } from "../ChromeIcons.tsx";
import { TreeItem, TreeNode } from "../Tree.tsx";
import EntityPill from "../EntityPill.tsx";
import { useOptionalSessionPorts } from "../../registries/session.tsx";
import { scopedEntityFacts } from "../../entity-facts.ts";
import { ownedAction } from "../../keyboard/context.tsx";
import {
  type PartRowSlots,
  toolBrief,
  type ToolPresentation,
} from "../../registries/renderers.ts";
import TimeText from "../TimeText.tsx";
import { BoundDisclosure, useDisclosure } from "../Disclosure.tsx";
import { contextTarget } from "../context-target.ts";
import { loadToolOutput, toolOutputCopyText } from "./copy-output.ts";
import {
  ContentIdentityProvider,
  contentOwner,
  transcriptDisclosureIdentity,
  useContentIdentity,
  useRecordPlacement,
  useToolDetail,
  useToolDetailOwner,
} from "../../features/transcript-context.tsx";

export default function ToolFrame(props: {
  call: ToolCall;
  live?: boolean;
  row?: PartRowSlots;
  waiting: boolean;
  body(call?: ToolCall): Element;
  hasContent?(): boolean;
  nested?(after: boolean, call?: ToolCall): Element;
  presentation?: ToolPresentation;
  prefs?: Preferences;
  onOpenChild?(id: string): void;
}): Element {
  const session = useOptionalSessionPorts();
  const parent = useContentIdentity();
  const placement = useRecordPlacement();
  const readDetail = useToolDetail();
  const failure = () => toolFailure(props.call);
  const brief = () => toolBrief(props.call, props.presentation);
  const identity = () => ({ ...parent, callID: props.call.callID });
  const identify = transcriptDisclosureIdentity();
  const disclosure = () => identify({ content: identity() });
  const input = () => ({
    category: props.presentation?.category ?? "toolOutput" as const,
    prefs: () => props.prefs ?? {},
    required: props.row?.required,
  });
  const collapsed = () => props.call.collapsed === true;
  const hasContent = () =>
    !!props.row?.extra || collapsed() || (props.hasContent?.() ?? true);
  const state = useDisclosure("tool", disclosure, input);
  const open = () => hasContent() && state.open();
  const lazy = () => collapsed() && !!readDetail && !!parent.partID;
  const detailOwner = createMemo(() =>
    lazy() && open() ? readDetail!(parent.messageID, parent.partID!) : undefined
  );
  const detailState = useToolDetailOwner(detailOwner, () => lazy() && open());
  const resolvedCall = () => {
    const current = detailState();
    return current?.state === "ready" ? current.call : props.call;
  };
  const loadOutput = () =>
    loadToolOutput(readDetail!(parent.messageID, parent.partID!));
  const toggle = () => {
    if (hasContent()) void state.set(!open());
  };
  ownedAction("tool.toggle", toggle);
  contentOwner(identity, {
    expanded: open,
    get toggle() {
      return hasContent() ? toggle : undefined;
    },
  });
  return (
    <ContentIdentityProvider value={identity()}>
      <section
        ref={contextTarget(() => ({
          kind: "tool",
          data: {
            ...identity(),
            placement,
            ...props.presentation?.copy,
            output: toolOutputCopyText(resolvedCall()),
            loadOutput: lazy() && detailState()?.state !== "ready"
              ? loadOutput
              : undefined,
          },
        }))}
        class={["otk-tool-line", {
          "otk-tool-waiting": props.waiting,
          "is-error": !!failure(),
        }]}
        data-tool={props.call.tool}
        data-tool-status={props.call.status}
      >
        <BoundDisclosure
          tooltip="Tool call - show or hide its inputs, result and available details."
          kind="tool"
          binding={state}
          variant="label"
          tone={props.row?.tone}
          class="otk-tool-toggle"
          lead={() => props.presentation?.icon() ?? <ToolIcon />}
          label={props.row?.label ?? props.presentation?.verb ??
            props.call.tool}
          hasContent={hasContent}
          labelContent={props.row ? undefined : () => (
            <>
              <span
                class="otk-tool-verb otk-control-label"
                title={props.presentation?.verb ?? props.call.tool}
              >
                {props.presentation?.verb ?? props.call.tool}
              </span>{" "}
              <Show when={props.presentation?.target}>
                <span
                  class="otk-tool-target otk-id otk-control-label"
                  title={props.presentation?.target}
                >
                  {props.presentation?.target}
                </span>
                {" "}
              </Show>
              <Show when={brief()}>
                {(summary) => (
                  <>
                    <span
                      class="otk-tool-brief otk-control-label"
                      title={summary()}
                    >
                      {summary()}
                    </span>
                    {" "}
                  </>
                )}
              </Show>
              <Show when={props.presentation?.changes}>
                {(changes) => (
                  <>
                    <span class="otk-tool-add">+{changes().additions}</span>
                    {" "}
                    <span class="otk-tool-del">−{changes().deletions}</span>
                    {" "}
                  </>
                )}
              </Show>
              <Show when={props.live === true && !props.waiting}>
                <ActivityIndicator small />
                {" "}
              </Show>
              <Show when={props.waiting}>
                <span>Awaiting permission</span>
                {" "}
              </Show>
              <Show when={failure()}>
                <span
                  class="otk-control-label"
                  title={failure()}
                >
                  Failed
                </span>
                {" "}
              </Show>
              <Show when={segmentTime(props.call.time)}>
                {(time) => <TimeText class="otk-tool-duration" time={time()} />}
              </Show>
            </>
          )}
          layout={({ trigger, region, open, frame }) => (
            <TreeNode
              class="otk-tool-row"
              heading={{ class: "otk-tool-state" }}
              ref={frame}
              trigger={{
                variant: "span",
                element: trigger,
                hasBox: hasContent,
              }}
              bodyVisible={open()}
              detail={props.row?.detail}
              feedbackGutter
              feedback={failure()
                ? () => (
                  <FeedbackStatus
                    placement="record"
                    subgrid
                    time={props.call.time.end}
                    feedback={errorFeedback(failure(), {
                      actionLabel: props.presentation?.verb ?? props.call.tool,
                      target: {
                        ...identity(),
                        label: props.presentation?.target ?? props.call.tool,
                      },
                    }, props.call)}
                  />
                )
                : undefined}
              trail={props.presentation?.entity || props.row?.trail
                ? () => (
                  <>
                    <Show when={props.presentation?.entity}>
                      {(entity) => (
                        <EntityPill
                          label={entity().label}
                          facts={scopedEntityFacts(session, {
                            ...entity(),
                            tool: props.call,
                          })}
                          onOpenChild={props.onOpenChild}
                        />
                      )}
                    </Show>
                    {props.row?.trail?.()}
                  </>
                )
                : undefined}
              region={region}
            />
          )}
        >
          {() => {
            const current = () => detailState();
            const waitingDetails = () =>
              lazy() &&
              (!current() || current()?.state === "idle" ||
                current()?.state === "loading");
            const failedDetails = () => lazy() && current()?.state === "failed";
            const activeCall = () => resolvedCall();
            const hasNested = () =>
              !waitingDetails() && !failedDetails() && !!props.nested &&
              !!activeCall().children?.length;
            return (
              <>
                <TreeItem last={!hasNested() && !props.row?.extra}>
                  <TreeNode
                    header={() => (
                      <div
                        class="otk-tool-body"
                        aria-busy={waitingDetails() ? "true" : undefined}
                      >
                        <Show when={waitingDetails()}>
                          <small class="otk-muted">Loading details...</small>
                        </Show>
                        <Show when={failedDetails()}>
                          <small class="otk-muted">Details unavailable</small>
                          <Show when={detailOwner()}>
                            {(owner) => (
                              <ActionButton
                                action={{
                                  availability: () => ({ available: true }),
                                  subscribe: (listener) =>
                                    owner().subscribe(listener),
                                  run: () => {
                                    owner().retry();
                                    return Promise.resolve({ kind: "shown" });
                                  },
                                }}
                              >
                                Retry
                              </ActionButton>
                            )}
                          </Show>
                        </Show>
                        <Show when={!waitingDetails() && !failedDetails()}>
                          {props.body(activeCall())}
                        </Show>
                      </div>
                    )}
                  />
                </TreeItem>
                <Show when={hasNested()}>
                  {props.nested?.(!!props.row?.extra, activeCall())}
                </Show>
                {props.row?.extra?.()}
              </>
            );
          }}
        </BoundDisclosure>
      </section>
    </ContentIdentityProvider>
  );
}
