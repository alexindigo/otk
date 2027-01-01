// SPDX-License-Identifier: LGPL-3.0-only
import "./TurnPath.css" with { type: "text" };
import {
  createMemo,
  type Element,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from "solid-js";
import {
  type CodeBlockSource,
  helperOpenLabel,
  isToolTurnPathKind,
  metaList,
  toolStopDetails,
  type TurnPathToolDetail,
} from "@otk/client";
import type { Preferences } from "@otk/protocol";
import ActionButton from "./ActionButton.tsx";
import {
  DelegateIcon,
  FetchIcon,
  FileIcon,
  PencilIcon,
  QuestionIcon,
  SearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldXIcon,
  SkillIcon,
  TasksIcon,
  TerminalIcon,
  ToolIcon,
} from "./ChromeIcons.tsx";
import { clockText, useClockDay } from "./Clock.tsx";
import { BoundDisclosure, useDisclosure } from "./Disclosure.tsx";
import {
  type ContentIdentity,
  ContentIdentityProvider,
  failedToolDetailOwners,
  transcriptDisclosureIdentity,
  useToolDetail,
  useToolDetailOwners,
} from "../features/transcript-context.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { scopedEntityFacts } from "../entity-facts.ts";
import Blocks from "./Blocks.tsx";
import CodeBlock from "./CodeBlock.tsx";
import EntityPill from "./EntityPill.tsx";
import FailureContent from "./FailureContent.tsx";
import ResponseProgress from "./ResponseProgress.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import { useRecordKindsRegion } from "./RecordKinds.tsx";
import { tooltip } from "./tooltip.ts";
import { ContentWindow } from "./VirtualList.tsx";
import NativeSource from "./parts/NativeSource.tsx";
import { RecordDetails, recordFailure } from "./parts/RecordDetails.tsx";
import { unknownPartPreview, unknownPartSource } from "./parts/unknown-part.ts";
import {
  formatTurnPathTiming,
  type TurnPathKind,
  type TurnPathRecord,
  type TurnPathSkill,
  type TurnPathStop,
  turnPathStopAction,
} from "./turn-path.ts";

function StopGlyph(props: { kind: TurnPathKind }): Element {
  return (
    <Switch>
      <Match when={props.kind === "tool-shell"}>
        <TerminalIcon />
      </Match>
      <Match when={props.kind === "tool-read"}>
        <FileIcon />
      </Match>
      <Match when={props.kind === "tool-edit"}>
        <PencilIcon />
      </Match>
      <Match when={props.kind === "tool-search"}>
        <SearchIcon />
      </Match>
      <Match when={props.kind === "tool-fetch"}>
        <FetchIcon />
      </Match>
      <Match when={props.kind === "tool-delegate"}>
        <DelegateIcon />
      </Match>
      <Match when={props.kind === "tool-todo"}>
        <TasksIcon />
      </Match>
      <Match when={props.kind === "tool-question"}>
        <QuestionIcon />
      </Match>
      <Match when={props.kind === "tool"}>
        <ToolIcon />
      </Match>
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

export function TurnPathMark(props: {
  kind: TurnPathKind;
  inline?: boolean;
  statusLabel?: string;
}): Element {
  return (
    <span
      class={["otk-turn-path-mark", `is-${props.kind}`, {
        "is-inline": props.inline,
        "is-tool-icon": isToolTurnPathKind(props.kind),
      }]}
      role={props.statusLabel ? "img" : undefined}
      aria-label={props.statusLabel}
      aria-hidden={props.statusLabel ? undefined : "true"}
    >
      <StopGlyph kind={props.kind} />
    </span>
  );
}

export function TurnPathFoldPin(props: {
  large?: boolean;
  open: boolean;
  connectAbove: boolean;
  connectBelow: boolean;
  tooltip?: string;
  hoverTiming?: string;
  before?: () => Element;
}): Element {
  return (
    <span
      class={["otk-turn-path-pin is-fold-toggle", {
        "is-first": !props.connectAbove,
        "is-last": !props.connectBelow,
        "is-open": props.open,
        "is-large": props.large,
      }]}
      {...tooltip(props.tooltip)}
    >
      <Show when={props.before || props.hoverTiming}>
        <span class="otk-turn-path-fold-before">
          <Show when={props.hoverTiming}>
            {(text) => (
              <span class="otk-turn-path-fold-hover-time" aria-hidden="true">
                {text()}
              </span>
            )}
          </Show>
          {props.before?.()}
        </span>
      </Show>
      <svg
        class="otk-turn-path-fold-sign"
        viewBox="0 0 18 18"
        aria-hidden="true"
      >
        <circle cx="9" cy="9" r="8" />
        <path d="M5.5 9h7" />
        <path class="otk-turn-path-fold-plus" d="M9 5.5v7" />
      </svg>
    </span>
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
  const beadAction = turnPathStopAction(() => props.onBeadClick?.());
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
      data-turn-path-members={props.stop?.memberIDs?.join(" ")}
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
          const mark = () => (
            <TurnPathMark
              kind={props.kind}
              statusLabel={stop().memberIDs && props.kind === "error"
                ? "Failed"
                : undefined}
            />
          );
          return (
            <TurnPathPin>
              <Show
                when={!!props.onBeadClick}
                fallback={
                  <span
                    class="otk-turn-path-bead is-passive"
                    {...tooltip(tooltipText())}
                  >
                    {mark()}
                  </span>
                }
              >
                <ActionButton
                  class="otk-turn-path-bead"
                  label={tooltipText()}
                  tooltip={tooltipText()}
                  action={beadAction}
                >
                  {mark()}
                </ActionButton>
              </Show>
              <Show when={timing()}>
                {(text) => (
                  <span class="otk-turn-path-hover-time" aria-hidden="true">
                    {text()}
                  </span>
                )}
              </Show>
            </TurnPathPin>
          );
        }}
      </Show>
      <div class="otk-turn-path-body">{untrack(() => props.children)}</div>
    </div>
  );
}

export function TurnPathPin(props: { children: Element }): Element {
  return <div class="otk-turn-path-pin">{props.children}</div>;
}

export function TurnPathBody(props: { children: Element }): Element {
  return <div class="otk-turn-path-body">{props.children}</div>;
}

function ToolDetailSection(props: {
  label: string;
  source: CodeBlockSource;
  truncated?: boolean;
}): Element {
  return (
    <div class="otk-turn-path-tool-section">
      <div>{props.label}</div>
      <CodeBlock source={props.source} />
      <Show when={props.truncated}>
        <div>Output preview truncated.</div>
      </Show>
    </div>
  );
}

/** Expandable Variant C chip stop (tool call, permission decision, or completion
 * milestone): either its bead or pill unfolds the inline detail; Escape closes it. */
export function TurnPathChipStop(props: {
  stop: TurnPathStop;
  first?: boolean;
  last?: boolean;
  tailGap?: "message" | "milestone";
  toggleClass?: string;
  control?(button: HTMLButtonElement): () => void;
  onOpenChild?(id: string): void;
  renderRecords?(): Element;
  progress?: boolean;
}): Element {
  const identify = transcriptDisclosureIdentity();
  const readDetail = useToolDetail();
  const binding = useDisclosure(
    "turnPathStop",
    () => identify({ owner: props.stop.id }),
  );
  const hasDetail = () =>
    !!(props.stop.detail || props.stop.toolDetails?.length ||
      props.stop.collapsedParts?.length || props.stop.records?.length);
  const collapsedOwners = createMemo(() =>
    binding.open() && readDetail && props.stop.collapsedParts?.length
      ? props.stop.collapsedParts.map((entry) =>
        readDetail(entry.messageID, entry.partID)
      )
      : []
  );
  const detailStates = useToolDetailOwners(
    collapsedOwners,
    () => binding.open() && collapsedOwners().length > 0,
  );
  const waitingDetails = () =>
    collapsedOwners().length > 0 &&
    detailStates().some((state) =>
      state.state === "idle" || state.state === "loading"
    );
  const failedOwners = createMemo(() =>
    failedToolDetailOwners(collapsedOwners(), detailStates())
  );
  const resolvedToolDetails = createMemo((): readonly TurnPathToolDetail[] => {
    const base = props.stop.toolDetails ?? [];
    if (!props.stop.collapsedParts?.length || !readDetail) return base;
    const states = detailStates();
    const hydratedById = new Map<string, TurnPathToolDetail>();
    const extras: TurnPathToolDetail[] = [];
    for (const state of states) {
      if (state.state !== "ready") continue;
      const detail = toolStopDetails(state.call);
      if (!detail) continue;
      if (base.some((item) => item.id === detail.id)) {
        hydratedById.set(detail.id, detail);
      } else {
        extras.push(detail);
      }
    }
    return [
      ...base.map((item) => hydratedById.get(item.id) ?? item),
      ...extras,
    ];
  });
  const openChildAction = turnPathStopAction(() => {
    if (props.stop.childSessionID) {
      props.onOpenChild?.(props.stop.childSessionID);
    }
  });
  let button: HTMLButtonElement | undefined;
  onSettled(() => button && props.control?.(button));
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
      triggerRef={(element) => button = element}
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
          <Show when={props.progress}>
            <ResponseProgress />
          </Show>
        </TurnPathRow>
      )}
    >
      {() => (
        <>
          <Show
            when={props.stop.detail ||
              (props.stop.childSessionID && props.onOpenChild)}
          >
            <div class="otk-turn-path-note">
              <Show when={props.stop.detail}>
                <span class="otk-turn-path-note-text">{props.stop.detail}</span>
              </Show>
              <Show when={props.stop.childSessionID && props.onOpenChild}>
                <ActionButton
                  class="otk-turn-path-note-link"
                  label={helperOpenLabel()}
                  tooltip="Open helper - view this helper session."
                  action={openChildAction}
                >
                  <span class="otk-control-label">Open helper</span>
                </ActionButton>
              </Show>
            </div>
          </Show>
          <Show when={waitingDetails()}>
            <div class="otk-turn-path-note" aria-busy="true">
              <small class="otk-muted">Loading details...</small>
            </div>
          </Show>
          <Show when={failedOwners().length}>
            <div class="otk-turn-path-note">
              <small class="otk-muted">Details unavailable</small>
              <ActionButton
                action={{
                  availability: () => ({ available: true }),
                  subscribe: (listener) => {
                    const offs = failedOwners().map((owner) =>
                      owner.subscribe(listener)
                    );
                    return () => {
                      for (const off of offs) off();
                    };
                  },
                  run: () => {
                    for (const owner of failedOwners()) owner.retry();
                    return Promise.resolve({ kind: "shown" });
                  },
                }}
              >
                Retry
              </ActionButton>
            </div>
          </Show>
          <Show when={resolvedToolDetails().length}>
            <ScrollRegion
              class="otk-turn-path-tool-details"
              aria-label="Tool details"
            >
              <For
                each={resolvedToolDetails()}
                keyed={(detail) => detail.id}
              >
                {(detail) => (
                  <div class="otk-turn-path-tool-call">
                    <Show when={detail().heading}>
                      <div>{detail().heading}</div>
                    </Show>
                    <Show when={detail().input}>
                      {(input) => (
                        <ToolDetailSection
                          label={input().label}
                          source={input().language === "javascript"
                            ? {
                              kind: "fence",
                              text: input().text,
                              lang: input().language,
                            }
                            : { kind: "request", text: input().text }}
                        />
                      )}
                    </Show>
                    <Show when={detail().output}>
                      {(output) => (
                        <ToolDetailSection
                          label={output().label}
                          source={{ kind: "output", text: output().text }}
                          truncated={output().truncated}
                        />
                      )}
                    </Show>
                  </div>
                )}
              </For>
            </ScrollRegion>
          </Show>
          {props.renderRecords?.()}
        </>
      )}
    </BoundDisclosure>
  );
}

/** One skill spine bead and a direct preview button for each skill loaded. */
export function TurnPathSkillStop(props: {
  stop: TurnPathStop;
  first?: boolean;
  last?: boolean;
  tailGap?: "message" | "milestone";
  onOpenSkill?(skill: TurnPathSkill): void;
  control?(button: HTMLButtonElement): () => void;
}): Element {
  const skills = () =>
    props.stop.skills ?? (props.stop.skill ? [props.stop.skill] : []);
  function openFirstSkill() {
    const first = skills()[0];
    if (first) props.onOpenSkill?.(first);
  }
  let button: HTMLButtonElement | undefined;
  onSettled(() => button && props.control?.(button));
  return (
    <TurnPathRow
      kind="skill"
      stop={props.stop}
      first={props.first}
      last={props.last}
      tailGap={props.tailGap}
      onBeadClick={openFirstSkill}
    >
      <div class="otk-turn-path-skill-row">
        <span class="otk-turn-path-skill-prefix">
          {skills().length > 1 ? "Load skills " : "Load skill "}
        </span>
        <For each={skills()} keyed={false}>
          {(skill, index) => (
            <ActionButton
              class="otk-turn-path-skill-link"
              label={skill().name}
              tooltip={`Load skill ${skill().name} - open skill view.`}
              action={turnPathStopAction(() => props.onOpenSkill?.(skill()))}
              ref={(element) => {
                if (index === 0 && element instanceof HTMLButtonElement) {
                  button = element;
                }
              }}
            >
              <span class="otk-control-label">
                {skill().name}
                <span aria-hidden="true">
                  {index < skills().length - 1 ? ", " : ""}
                </span>
              </span>
            </ActionButton>
          )}
        </For>
      </div>
    </TurnPathRow>
  );
}

function TurnPathRecordDetails(props: {
  record: TurnPathRecord;
  identity: ContentIdentity;
  prefs: Preferences;
}): Element {
  const session = useOptionalSessionPorts();
  const part = () => props.record.part;
  const activity = () => {
    const value = part();
    return value.kind === "external" ? value.activity : undefined;
  };
  const body = () => {
    const value = part();
    return value.kind === "text" ? value.blocks : activity()?.body;
  };
  const identity = () => ({
    ...props.identity,
    ownerID: props.record.messageID,
    partID: part().id,
  });
  const failure = createMemo(() => recordFailure(part(), identity(), session));
  const source = () => unknownPartSource(part());
  const preview = createMemo(() => unknownPartPreview(part()));
  return (
    <ContentIdentityProvider value={identity()}>
      <div class="otk-turn-path-record-details">
        <Show when={activity()?.entity}>
          {(entity) => (
            <EntityPill
              label={entity().label}
              facts={scopedEntityFacts(session, entity())}
            />
          )}
        </Show>
        <Show when={failure()}>
          {(value) => <FailureContent placement="record" failure={value()} />}
        </Show>
        <RecordDetails
          time={props.record.time}
          parameters={activity()?.parameters}
        />
        <Show when={body()?.length ? body() : undefined}>
          {(blocks) => (
            <Blocks blocks={blocks()} conceal={props.prefs.conceal} />
          )}
        </Show>
        <Show when={source() || preview()}>
          <NativeSource
            reference={source()}
            preview={preview()}
            prefs={props.prefs}
            presentation="flat"
          />
        </Show>
      </div>
    </ContentIdentityProvider>
  );
}

/** Shared unfolded record-detail + NativeSource renderer for context stops
 * (both standalone intervals and absorbed in-turn context records). */
export function TurnPathRecordList(props: {
  stopID: string;
  records: readonly TurnPathRecord[];
  identity: ContentIdentity;
  prefs: Preferences;
}): Element {
  return (
    <ContentWindow
      items={props.records}
      key={({ messageID, part }) => `${messageID}:${part.id}`}
      label="Record details"
      scope={props.stopID}
      render={(record) => (
        <TurnPathRecordDetails
          record={record()}
          identity={props.identity}
          prefs={props.prefs}
        />
      )}
    />
  );
}

/** Interval stops share the exact spine column and controls used by replies. */
export function TurnPathInterval(props: {
  stops: readonly TurnPathStop[];
  identity: ContentIdentity;
  prefs: Preferences;
  connectAbove?: boolean;
  connectBelow?: boolean;
  progressID?: string;
  bookkeeping?(): Element;
  control?(focus: (stopID: string) => boolean): () => void;
  onOpenChild?(id: string): void;
  onOpenSkill?(skill: TurnPathSkill): void;
}): Element {
  const triggers = new Map<string, HTMLButtonElement>();
  const region = useRecordKindsRegion();
  function focus(stopID: string) {
    const button = triggers.get(stopID);
    if (!button?.isConnected) return false;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest" });
    return true;
  }
  onCleanup(props.control?.(focus) ?? (() => {}));
  return (
    <div
      class={["otk-turn-path otk-turn-path-milestone", {
        "has-turn-path-below": props.connectBelow,
      }]}
      id={props.bookkeeping ? region?.id : undefined}
    >
      <Show when={props.bookkeeping}>
        <TurnPathRow
          kind="event"
          rail
          first={!props.connectAbove}
          last={!props.connectBelow && !props.stops.length}
          tailGap={props.connectBelow && !props.stops.length
            ? "milestone"
            : undefined}
        >
          {props.bookkeeping?.()}
        </TurnPathRow>
      </Show>
      <For each={props.stops} keyed={(stop) => stop.id}>
        {(stop, index) => {
          const first = () =>
            !props.connectAbove && !props.bookkeeping && index() === 0;
          const final = () => index() === props.stops.length - 1;
          const last = () => !props.connectBelow && final();
          const tailGap = () =>
            props.connectBelow && final() ? "milestone" : undefined;
          function control(button: HTMLButtonElement) {
            const id = stop().id;
            triggers.set(id, button);
            return () => {
              if (triggers.get(id) === button) triggers.delete(id);
            };
          }
          return (
            <Show
              when={stop().kind === "skill"}
              fallback={
                <TurnPathChipStop
                  stop={stop()}
                  first={first()}
                  last={last()}
                  tailGap={tailGap()}
                  toggleClass="otk-record-group-toggle"
                  control={control}
                  onOpenChild={props.onOpenChild}
                  progress={props.progressID !== undefined &&
                    stop().memberIDs?.includes(props.progressID)}
                  renderRecords={() => (
                    <TurnPathRecordList
                      stopID={stop().id}
                      records={stop().records ?? []}
                      identity={props.identity}
                      prefs={props.prefs}
                    />
                  )}
                />
              }
            >
              <TurnPathSkillStop
                stop={stop()}
                first={first()}
                last={last()}
                tailGap={tailGap()}
                control={control}
                onOpenSkill={props.onOpenSkill}
              />
            </Show>
          );
        }}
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
