// SPDX-License-Identifier: LGPL-3.0-only
import {
  type ActionControl,
  type TranscriptReply,
  unknownTime,
} from "@otk/client";
import type { Part, PermissionRequest, Preferences } from "@otk/protocol";
import {
  createEffect,
  createMemo,
  type Element,
  onCleanup,
  Show,
} from "solid-js";
import { transcriptDisclosureIdentity } from "../features/transcript-context.tsx";
import type { PartRowSlots } from "../registries/renderers.ts";
import ActivityIndicator from "./ActivityIndicator.tsx";
import ActionButton from "./ActionButton.tsx";
import { WorkLogIcon } from "./ChromeIcons.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import Disclosure from "./Disclosure.tsx";
import PartsView from "./PartsView.tsx";
import RecordKinds, { useRecordKindsRegion } from "./RecordKinds.tsx";
import { selection } from "./selection.ts";
import TimeText from "./TimeText.tsx";
import TimeValue from "./TimeValue.tsx";
import { TreeNode } from "./Tree.tsx";
import VirtualList from "./VirtualList.tsx";
import WorkFailureGroup from "./WorkFailureGroup.tsx";
import { type WorkRun, workRunKey, type WorkRuns } from "./work-log.ts";

function WorkTimeBar(props: {
  extent?: NonNullable<ReturnType<WorkRuns["rowTime"]>>["extent"];
}): Element {
  return (
    <svg
      class="otk-work-axis"
      viewBox="0 0 100 6"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <rect class="otk-work-axis-track" width="100" height="6" rx="3" />
      <Show when={props.extent}>
        {(extent) => (
          <>
            <Show when={extent().thinking}>
              {(thought) => (
                <rect
                  class="otk-work-axis-thought"
                  x={thought().x}
                  width={thought().width}
                  height="6"
                />
              )}
            </Show>
            <rect
              class="otk-work-axis-run"
              x={extent().x}
              width={extent().width}
              height="6"
              rx="3"
            />
          </>
        )}
      </Show>
    </svg>
  );
}

function RecordedParts(props: { children: Element }): Element {
  const region = useRecordKindsRegion();
  return (
    <div role="group" id={region?.id} aria-label={region?.label}>
      {props.children}
    </div>
  );
}

export default function WorkRunList(props: {
  work: WorkRuns;
  reply: TranscriptReply;
  selected?: string;
  prefs: Preferences;
  directory?: string;
  permissions: PermissionRequest[];
  streaming: boolean;
  turnLive?: boolean;
  onOpenChild(id: string): void;
  childAction(id: string): ActionControl;
  onFeedback: NonNullable<Parameters<typeof ActionButton>[0]["onFeedback"]>;
}): Element {
  const identify = transcriptDisclosureIdentity();
  createEffect(() => props.work, (work) => {
    const release = work.retainTime();
    if (release) onCleanup(release);
  });
  // Keep the renderer mounted while a record's disclosure changes. Its keyed
  // children, not the array returned by the fold projection, own row identity.
  const partView = (
    items: () => Part[],
    row?: PartRowSlots,
    focusHome?: (part: Part) => (() => void) | undefined,
    rowFor?: (part: Part) => PartRowSlots | undefined,
  ) => (
    <PartsView
      parts={items()}
      row={row}
      rowFor={rowFor}
      focusHome={focusHome}
      tree
      user={false}
      streaming={props.streaming}
      turnLive={props.turnLive}
      prefs={props.prefs}
      directory={props.directory}
      permissions={props.permissions}
      preparedTool={(part) => props.work.toolOf(part)}
      onOpenChild={props.onOpenChild}
      sourceID={(part) => props.work.sourceOf(part.id) ?? props.reply.firstID}
    />
  );
  function WorkRow(input: { run: WorkRun }): Element {
    const rowFacts = () => props.work.row(input.run.key)!;
    const records = () => rowFacts().records;
    const thoughts = () => rowFacts().thoughts;
    const preview = () => rowFacts().preview;
    const timing = createMemo(() => props.work.rowTime(input.run.key));
    const trail = () => (
      <ChromeMeta class="otk-work-run-fact">
        <Show
          when={rowFacts().waiting}
          fallback={input.run.live && (
            <>
              <ActivityIndicator small label="Running" />
              {" Running - "}
            </>
          )}
        >
          Awaiting permission
        </Show>
        <Show
          when={rowFacts().changes}
          fallback={
            <Show
              when={timing()?.duration}
              fallback={<TimeValue value={unknownTime()} />}
            >
              {(time) => <TimeText time={time()} />}
            </Show>
          }
        >
          {(changes) => (
            <>
              <span class="otk-work-add">+{changes().additions}</span>{" "}
              <span class="otk-work-del">−{changes().deletions}</span>
            </>
          )}
        </Show>
      </ChromeMeta>
    );
    const detail = () => (
      <div class="otk-work-run-detail">
        <div class="otk-work-run-preview">
          <ChromeMeta
            class={preview().mono ? "otk-work-command" : undefined}
            truncate
            title={preview().text}
          >
            {preview().text}
          </ChromeMeta>
          <Show when={preview().summary}>
            {(summary) => (
              <ChromeMeta
                class="otk-work-tool-summary"
                truncate
                title={summary()}
              >
                {summary()}
              </ChromeMeta>
            )}
          </Show>
          <Show when={input.run.child}>
            {(child) => (
              <ActionButton
                action={props.childAction(child())}
                class="otk-work-child otk-control-label"
                title="Open session"
                onFeedback={props.onFeedback}
              >
                Open session
              </ActionButton>
            )}
          </Show>
        </div>
        <WorkTimeBar extent={timing()?.extent} />
      </div>
    );
    const lead = () => (rowFacts().tool?.icon ?? WorkLogIcon)();
    const layout = (
      withPreview: boolean,
    ): NonNullable<import("./Disclosure.tsx").DisclosureProps["layout"]> =>
    ({ trigger, region, open, frame }) => (
      <TreeNode
        ref={frame}
        trigger={{ variant: "span", element: trigger }}
        bodyVisible={open()}
        trail={trail}
        detail={withPreview ? detail : undefined}
        region={region}
      />
    );
    const children = () => partView(() => [...records(), ...thoughts()]);
    const standard = () => (
      <Show
        when={input.run.partIDs.length > 1}
        fallback={partView(records, {
          get label() {
            return input.run.label;
          },
          get tone() {
            return input.run.failed ? "danger" : undefined;
          },
          required: () => input.run.failed,
          trail,
          detail,
          get extra() {
            return thoughts().length ? () => partView(thoughts) : undefined;
          },
        })}
      >
        <Disclosure
          tooltip={`Work run ${input.run.label} - show or hide its tool and activity records.`}
          kind="activity"
          variant="label"
          label={input.run.label}
          identity={identify({ owner: input.run.key })}
          input={{ category: "work", required: () => input.run.failed }}
          tone={input.run.failed ? "danger" : undefined}
          lead={lead}
          hasContent={() => records().length > 0 || thoughts().length > 0}
          layout={layout(true)}
        >
          {children}
        </Disclosure>
      </Show>
    );
    const selected = () => props.selected === input.run.key;
    let row: HTMLDivElement | undefined;
    createEffect(selected, (active) => {
      if (active) row?.scrollIntoView({ block: "nearest" });
    });
    return (
      <div
        ref={row}
        class={[
          selection({
            kind: "candidate",
            selected: selected(),
            class: "otk-work-run",
          }).class,
          rowFacts().paint,
        ]}
        data-work-run={input.run.key}
        data-work-source={rowFacts().source}
      >
        <Show when={input.run.repeatedFailure} fallback={standard()}>
          {(failure) => (
            <WorkFailureGroup
              run={input.run}
              failure={failure()}
              lead={lead}
              layout={layout(false)}
            >
              {children()}
            </WorkFailureGroup>
          )}
        </Show>
      </div>
    );
  }

  // Descendant source, code and diff windows borrow this measured viewport.
  return (
    <VirtualList
      keys={props.work.virtualKeys}
      label="Work runs"
      class="otk-work-list"
      samples={[{ role: "row", class: "otk-window-content-estimate" }]}
      pinned={props.selected ? [workRunKey(props.selected)] : []}
      render={(key) => {
        if (key === "run-attempts") {
          return (
            <div
              class="otk-work-recorded"
              role="group"
              aria-label="Run attempts"
            >
              <div class="otk-work-recorded-meta">
                <ChromeMeta>Run attempts</ChromeMeta>
              </div>
              {partView(
                () => props.work.attempts.map(({ part }) => part),
                undefined,
                undefined,
                (part) => {
                  const attempt = props.work.attempt(part.id);
                  return attempt && {
                    label: attempt.label,
                    fullLabel: true,
                    detail: () => <ChromeMeta>{attempt.cause}</ChromeMeta>,
                  };
                },
              )}
            </div>
          );
        }
        if (key === "thoughts") {
          return partView(() => props.work.trailingRecords);
        }
        if (key === "bookkeeping") {
          return (
            <RecordKinds
              items={props.work.bookkeeping}
              activity={props.work.recordedActivity}
              identity={props.reply.key}
              label="Also recorded"
              prefs={props.prefs}
              render={(visible, meta, focusHome) => (
                <div class="otk-work-recorded">
                  <div class="otk-work-recorded-meta">
                    <ChromeMeta truncate title="Also recorded">
                      Also recorded
                    </ChromeMeta>
                    {meta()}
                  </div>
                  <RecordedParts>
                    {partView(visible, undefined, focusHome)}
                  </RecordedParts>
                </div>
              )}
            />
          );
        }
        return (
          <Show when={props.work.runAt(key)}>
            {(run) => <WorkRow run={run()} />}
          </Show>
        );
      }}
    />
  );
}
