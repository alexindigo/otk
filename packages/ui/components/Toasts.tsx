// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./Toasts.css" with { type: "text" };
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  type Element,
  For,
  onCleanup,
  onSettled,
  Show,
} from "solid-js";
import { ActivityIcon, AlertIcon, CheckIcon } from "./ChromeIcons.tsx";
import {
  type ConnectionInput,
  type EntityStateStore,
  lamp,
  lampRunning,
  type Note,
  type NoteAction,
  noteServerNotice,
  notificationBody,
  notificationFailure,
  type Selection,
} from "@otk/client";
import { entityKey } from "@otk/protocol";
import { toastLifetime, type ToastsModel } from "../features/notify/toast.ts";
import { toastMeta } from "../features/notify/meta.ts";
import {
  newestToastKey,
  type StackSlot,
  stackSlots,
} from "../features/notify/stack-layout.ts";
import Toast from "./surface/Toast.tsx";
import RequestAge from "./RequestAge.tsx";
import { FailureDetailsFacts } from "./FailureContent.tsx";
import { detailsAddFacts } from "./notice-details.ts";
import Clock from "./Clock.tsx";
import Popover, { type PopoverControl } from "./surface/Popover.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import ActionButton from "./ActionButton.tsx";
import {
  sessionSelectionControl,
  sessionTargetOpenControl,
} from "./session-open.ts";
import StatusLight from "./StatusLight.tsx";
import { MetaItem, MetaRow } from "./MetaRow.tsx";
import { ProjectAvatar } from "./ProjectChip.tsx";
import ScrollRegion, { type ScrollRegionControl } from "./ScrollRegion.tsx";
import ServerCheck from "./ServerCheck.tsx";
import NoticeFrame, { NoticeRow } from "./NoticeFrame.tsx";

export default function Toasts(
  props: {
    model: ToastsModel;
    placement?: "transcript" | "frame";
    detail?(note: Note): Element;
    entities?(sidecar: string): EntityStateStore | undefined;
    server?(sidecar: string): ConnectionInput | undefined;
    onMore(): void;
  },
): import("solid-js").Element {
  const { commands } = useCommandPorts();
  let more: HTMLButtonElement | undefined, stack: HTMLElement | undefined;
  const [revision, setRevision] = createSignal(0);
  onCleanup(props.model.subscribe(() => setRevision((n) => n + 1)));
  const layout = createMemo(
    (previous?: { page: number; slots: StackSlot[] }) => {
      revision();
      const { page, items } = props.model.state;
      return {
        page,
        slots: stackSlots(
          previous?.page === page ? previous.slots : [],
          props.model.visible(),
          items,
        ),
      };
    },
  );
  const remaining = createMemo(() => {
    revision();
    return props.model.remaining();
  });
  const paged = () => remaining().length > 0;
  let scroll: ScrollRegionControl | undefined;
  createEffect(
    () => props.placement === "transcript" && newestToastKey(layout().slots),
    (newest) => {
      if (newest) onSettled(() => scroll?.scrollTo(0, 0));
    },
  );
  const overflow = () => {
    const items = remaining();
    const failures = items.filter((item) => item.note.kind === "error")
      .reduce(
        (count, item) => count + (notificationFailure(item.note)?.count ?? 1),
        0,
      );
    const attention =
      items.filter((item) =>
        item.note.kind === "permission" || item.note.kind === "question"
      ).length;
    const other =
      items.filter((item) =>
        !["error", "permission", "question"].includes(item.note.kind)
      ).length;
    return [
      failures
        ? `${failures} more ${failures === 1 ? "failure" : "failures"}`
        : "",
      attention ? `${attention} more need you` : "",
      other ? `${other} more notifications` : "",
    ].filter(Boolean).join(", ");
  };
  return (
    <section
      ref={(el) => stack = el}
      tabindex={-1}
      class={["otk-toasts", {
        "is-paged": paged(),
        "is-transcript": props.placement === "transcript",
      }]}
      aria-label="Notifications"
      aria-live="polite"
    >
      <ScrollRegion
        class="otk-toast-stack"
        frameClass="otk-toast-stack-frame"
        axis="y"
        inactive={!paged() && props.placement !== "transcript"}
        control={(control) => scroll = control}
      >
        <For
          each={layout().slots}
          keyed={(slot) => slot.item.note.id}
        >
          {(slot) => {
            const item = () => slot().item;
            const vacant = () => slot().vacant;
            const note = () => item().note;
            const serverNotice = createMemo(() => noteServerNotice(note()));
            const failure = createMemo(() => notificationFailure(note()));
            const meta = createMemo(() => toastMeta(note(), failure()));
            const signal = () => {
              switch (note().kind) {
                case "conflict":
                case "warning":
                  return "warning";
                case "info":
                  return note().operation || failure() ? "info" : undefined;
                case "error":
                  return "error";
              }
            };
            const session = () =>
              !note().operation && props.entities && note().sessionRef;
            const unknownSession = () => meta().unknownSession;
            const targetOpen = () => meta().open;
            const actions = () =>
              note().actions.filter((action) =>
                action !== targetOpen() &&
                !(unknownSession() && action.command === "session.open")
              );
            const openControl = (offer: NoteAction, label: string) => {
              const active = item().delivery.current;
              const action = offer.command === "session.open-pending"
                ? commands.control(offer.command, offer.args, {
                  active,
                  target: { label },
                  // The navigation owner already returns its shown verdict.
                  shown: () => true,
                  unshown: "The pending session did not open.",
                  recovery:
                    "Return to the task or project with the pending session",
                })
                // A link points to its destination even in that conversation.
                // Button-only Open offers still describe a state transition.
                : (meta().href
                  ? sessionSelectionControl
                  : sessionTargetOpenControl)(
                    commands,
                    offer.args as Selection,
                    label,
                    active,
                  );
              return {
                ...action,
                availability: () => {
                  const offer = action.availability();
                  // Keep the target text without offering a transition that
                  // the command owner cannot perform in this scope.
                  return offer.available
                    ? offer
                    : { ...offer, hidden: true as const };
                },
              };
            };
            const detail = createMemo(() => props.detail?.(note()));
            const location = () => meta().location;
            const heading = () =>
              note().operation || note().kind === "info"
                ? note().title
                : failure()?.heading ?? note().title;
            const body = () => {
              const text = failure()?.reason ??
                (note().referenceOnly || !targetOpen()
                  ? note().body
                  : undefined);
              return text !== heading() ? text : undefined;
            };
            const preview = () => {
              const text = body();
              return text && text.length > 140
                ? `${text.slice(0, 137)}...`
                : text;
            };
            const name = () => meta().headingTarget;
            const subject = () => {
              const label = failure()?.value.facts?.target?.label;
              const loc = location();
              return loc && label &&
                  ![loc.project.name, loc.task, loc.session].includes(label)
                ? label
                : undefined;
            };
            const strong = () => (
              <strong
                class="otk-toast-title otk-control-label"
                title={heading()}
              >
                {heading()}
              </strong>
            );
            const targetLabel = (label: () => string) => (
              <Show
                when={targetOpen()}
                fallback={
                  <span class="otk-toast-plain-target otk-control-label">
                    {label()}
                  </span>
                }
              >
                {(action) => (
                  <ActionButton
                    class="otk-toast-target otk-control-label"
                    href={meta().href}
                    action={openControl(action(), label())}
                    title={`Open ${label()}`}
                    unoffered={
                      <span class="otk-toast-plain-target">{label()}</span>
                    }
                  >
                    {label()}
                  </ActionButton>
                )}
              </Show>
            );
            const fallbackOpen = () => {
              const action = targetOpen();
              if (!action) return;
              const loc = location();
              return loc
                ? !loc.task && !meta().session ? action : undefined
                : !name() || name() === body()
                ? action
                : undefined;
            };
            const locationLine = () => (
              <Show when={location()}>
                {(loc) => {
                  const project = () => loc().project;
                  const sessionLabel = () => meta().session;
                  const projectLabel = (compact = false) => (
                    <span class="otk-toast-project">
                      <ProjectAvatar {...project()} size="compact" />
                      <span
                        class={[
                          "otk-toast-project-name otk-control-label",
                          { "is-compact": compact },
                        ]}
                      >
                        {project().name}
                      </span>
                    </span>
                  );
                  const taskLabel = (task: () => string, compact = false) => (
                    <span
                      class={[
                        "otk-toast-task-name otk-control-label",
                        { "is-compact": compact },
                      ]}
                    >
                      {task()}
                    </span>
                  );
                  return (
                    <MetaRow
                      whole={!meta().href}
                      intrinsic={!meta().href}
                      reflowLead={!meta().href && !note().operation?.pendingID}
                      class={meta().href
                        ? "otk-toast-location has-session-link"
                        : "otk-toast-location"}
                    >
                      <Show when={!note().operation?.pendingID}>
                        <MetaItem
                          rank={2}
                          required={!!meta().href}
                          class="otk-toast-heading"
                        >
                          {strong()}
                        </MetaItem>
                      </Show>
                      <MetaItem
                        rank={0}
                        required
                        class="otk-toast-project-item"
                        title={project().name}
                        compact={projectLabel(true)}
                      >
                        {projectLabel()}
                      </MetaItem>
                      <Show when={loc().task}>
                        {(task) => (
                          <MetaItem
                            rank={1}
                            required={!sessionLabel() && !!meta().href}
                            class="otk-toast-task"
                            title={task()}
                            compact={sessionLabel()
                              ? taskLabel(task, true)
                              : undefined}
                          >
                            {sessionLabel()
                              ? taskLabel(task)
                              : targetLabel(task)}
                          </MetaItem>
                        )}
                      </Show>
                      <Show when={sessionLabel()}>
                        {(label) => (
                          <MetaItem
                            rank={3}
                            required={!!note().operation?.pendingID ||
                              !!meta().href}
                            class="otk-toast-session"
                            title={label()}
                          >
                            {targetLabel(label)}
                          </MetaItem>
                        )}
                      </Show>
                    </MetaRow>
                  );
                }}
              </Show>
            );
            const urgent = () => !serverNotice() && (note().kind === "server" ||
              note().lifetime === "sticky" && !!note().operation ||
              note().kind === "error" && !note().operation);
            const anchor = `--otk-toast-${
              createUniqueId().replace(/[^a-zA-Z0-9-]/g, "")
            }`;
            const [details, bindDetails] = createSignal<PopoverControl>();
            const detailsOpen = () => details()?.expanded() ?? false;
            createEffect(vacant, (hidden) => {
              if (hidden && detailsOpen()) details()?.close(false);
            });
            let closePressedWithDetails = false;
            let cardHeld = false;
            const hold = () =>
              props.model.hold(note().id, cardHeld || detailsOpen());
            const detailsLocation = () =>
              location() ? notificationBody(note()) : unknownSession() ||
                failure()?.target.label ||
                (targetOpen() ? note().body : undefined);
            const titleId = createUniqueId();
            const dismiss = (
              event: MouseEvent & { currentTarget: HTMLButtonElement },
            ) => {
              const restore = event.detail === 0 || closePressedWithDetails ||
                detailsOpen();
              closePressedWithDetails = false;
              const buttons = [
                ...(stack?.querySelectorAll<HTMLButtonElement>(
                  ".otk-toast .otk-toast-close",
                ) ?? []),
              ];
              const index = buttons.indexOf(event.currentTarget);
              const next = buttons[index + 1] ?? buttons[index - 1];
              if (detailsOpen()) details()?.close(false);
              item().delivery.dismiss();
              if (restore) {
                focusControl(
                  next?.isConnected ? next : more?.isConnected ? more : stack,
                );
              }
            };
            return (
              <Toast
                id={note().id}
                kind={note().kind}
                lifetime={toastLifetime(note())}
                signal={signal()}
                anchorName={anchor}
                vacant={vacant()}
                systemLabel={serverNotice() ? titleId : undefined}
                onHold={(held) => {
                  cardHeld = held;
                  hold();
                }}
                onDismiss={dismiss}
                onDismissPointerDown={() =>
                  closePressedWithDetails = detailsOpen()}
                content={(close) => (
                  <Show
                    when={serverNotice()}
                    fallback={
                      <NoticeFrame embedded class="otk-toast-row">
                        <span class="otk-toast-lead">
                          <Show
                            when={session()}
                            fallback={urgent() || signal() === "error" ||
                                signal() === "warning"
                              ? <AlertIcon />
                              : note().kind === "done"
                              ? <CheckIcon />
                              : <ActivityIcon />}
                          >
                            {(ref) => (
                              <StatusLight
                                state={lamp(
                                  props.entities?.(ref().sidecar),
                                  entityKey("session", ref().session),
                                )}
                                running={lampRunning(
                                  props.entities?.(ref().sidecar),
                                  entityKey("session", ref().session),
                                )}
                              />
                            )}
                          </Show>
                        </span>
                        <div class="otk-toast-main">
                          <NoticeRow
                            inlineContent
                            class="otk-toast-line"
                            role={urgent() ? "alert" : "status"}
                            aria-atomic="true"
                            aria-label={[
                              heading(),
                              notificationBody(note()),
                              body(),
                            ]
                              .filter(Boolean).join(": ")}
                          >
                            <Show
                              when={location()}
                              fallback={
                                <>
                                  {strong()}
                                  <Show
                                    when={name() && name() !== body()
                                      ? name()
                                      : undefined}
                                  >
                                    {(label) => targetLabel(label)}
                                  </Show>
                                </>
                              }
                            >
                              <Show when={note().operation?.pendingID}>
                                {strong()}
                              </Show>
                              {locationLine()}
                            </Show>
                          </NoticeRow>
                          <div class="otk-toast-controls">
                            <Show
                              when={detailsAddFacts({
                                referenceOnly: note().referenceOnly,
                                shown: [
                                  heading(),
                                  preview(),
                                  location() ? subject() : name(),
                                ],
                                reason: body() ?? heading(),
                                // The location row supplies these facts separately.
                                target: location()
                                  ? undefined
                                  : detailsLocation(),
                                failure: failure(),
                                injected: !!detail(),
                              })}
                            >
                              <div class="otk-toast-disclosure">
                                <Popover
                                  label="Details"
                                  trigger={
                                    <span class="otk-control-label">
                                      Details
                                    </span>
                                  }
                                  triggerClass="otk-toast-details-button"
                                  anchorName={anchor}
                                  place="beside"
                                  restoreOnLightDismiss
                                  control={bindDetails}
                                  onOpen={hold}
                                  onClose={hold}
                                >
                                  <Show when={detailsOpen()}>
                                    <div class="otk-toast-details">
                                      <p>{detailsLocation() || "OTK"}</p>
                                      <p>{body() ?? heading()}</p>
                                      <Show when={failure()}>
                                        {(value) => (
                                          <>
                                            <Show when={value().recovery}>
                                              {(text) => <p>{text()}</p>}
                                            </Show>
                                            <FailureDetailsFacts
                                              failure={value()}
                                              shownReason={body() ?? heading()}
                                            />
                                          </>
                                        )}
                                      </Show>
                                      {detail()}
                                      <Show when={note().createdAt}>
                                        {(time) => <Clock at={time()} />}
                                      </Show>
                                    </div>
                                  </Show>
                                </Popover>
                              </div>
                            </Show>
                            {close()}
                          </div>
                        </div>
                        <Show
                          when={note().operation || subject() || preview() ||
                            (failure()?.count ?? 0) > 1}
                        >
                          <div class="otk-toast-more otk-toast-preview">
                            <Show when={subject()}>
                              {(text) => <p class="otk-toast-body">{text()}</p>}
                            </Show>
                            <Show when={preview()}>
                              {(text) => <p class="otk-toast-body">{text()}</p>}
                            </Show>
                            <Show when={(failure()?.count ?? 0) > 1}>
                              <p class="otk-toast-body">
                                {failure()!.count} identical failures
                              </p>
                            </Show>
                          </div>
                        </Show>
                        <Show
                          when={note().context || actions().length ||
                            fallbackOpen()}
                        >
                          <div class="otk-toast-more otk-toast-foot">
                            <RequestAge
                              class="otk-toast-age"
                              value={note().context}
                            />
                            <Show when={actions().length || fallbackOpen()}>
                              <div class="otk-toast-foot-actions">
                                <Show when={fallbackOpen()}>
                                  {(action) => (
                                    <ActionButton
                                      class="otk-toast-action"
                                      action={openControl(
                                        action(),
                                        action().label,
                                      )}
                                      tooltip={action().description}
                                    >
                                      {action().label}
                                    </ActionButton>
                                  )}
                                </Show>
                                <For each={actions()}>
                                  {(action) => (
                                    <button
                                      class="otk-toast-action"
                                      type="button"
                                      {...tooltip(action.description)}
                                      onClick={() =>
                                        void item().delivery.invoke(action)}
                                    >
                                      {action.label}
                                    </button>
                                  )}
                                </For>
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </NoticeFrame>
                    }
                  >
                    {(value) => (
                      <ServerCheck
                        titleId={titleId}
                        title={note().title}
                        notice={value()}
                        action={note().actions[0]}
                        connection={props.server?.(
                          note().operation?.sidecarId ?? "",
                        )}
                        close={close}
                        onAction={() => item().delivery.invokeDefault()}
                      />
                    )}
                  </Show>
                )}
              />
            );
          }}
        </For>
      </ScrollRegion>
      <Show when={paged()}>
        <div class="otk-toasts-pager">
          <button
            {...tooltip(
              "More notifications - load the next group in this stack.",
            )}
            ref={(el) => more = el}
            type="button"
            class="otk-toasts-more"
            onClick={() => props.model.more()}
          >
            <span class="otk-control-label" title={overflow()}>
              {overflow()}
            </span>
          </button>
        </div>
      </Show>
    </section>
  );
}
