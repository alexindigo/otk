// SPDX-License-Identifier: LGPL-3.0-only
import { tooltip } from "./tooltip.ts";
import "./Toasts.css" with { type: "text" };
import {
  createMemo,
  createSignal,
  type Element,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  ActivityIcon,
  AlertIcon,
  CheckIcon,
  CloseIcon,
} from "./ChromeIcons.tsx";
import {
  type EntityStateStore,
  lamp,
  type Note,
  notificationBody,
  notificationFailure,
  notificationSessionLabel,
  type Selection,
} from "@otk/client";
import { entityKey } from "@otk/protocol";
import type { ToastsModel } from "../features/notify/toast.ts";
import Toast from "./surface/Toast.tsx";
import RequestAge from "./RequestAge.tsx";
import { FailureDetailsFacts } from "./FailureContent.tsx";
import Clock from "./Clock.tsx";
import Disclosure from "./Disclosure.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import ActionButton from "./ActionButton.tsx";
import { sessionTargetOpenControl } from "./session-open.ts";
import StatusLight from "./StatusLight.tsx";
import { MetaItem, MetaRow } from "./MetaRow.tsx";
import { ProjectAvatar } from "./ProjectChip.tsx";
export default function Toasts(
  props: {
    model: ToastsModel;
    detail?(note: Note): Element;
    entities?(sidecar: string): EntityStateStore | undefined;
    layout?: "layer";
    onMore(): void;
  },
): import("solid-js").Element {
  const { commands } = useCommandPorts();
  let more: HTMLButtonElement | undefined, stack: HTMLElement | undefined;
  const [revision, setRevision] = createSignal(0);
  onCleanup(props.model.subscribe(() => setRevision((n) => n + 1)));
  const visible = createMemo(() => {
    revision();
    return props.model.visible();
  });
  const remaining = createMemo(() => {
    revision();
    return props.model.remaining();
  });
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
      class={["otk-toasts", { "is-layer": props.layout === "layer" }]}
      aria-label="Notifications"
      aria-live="polite"
    >
      <Show when={remaining().length > 0}>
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
      <For
        each={visible()}
        keyed={(item) => item.note.id}
      >
        {(item) => {
          const note = () => item().note;
          const failure = createMemo(() => notificationFailure(note()));
          const signal = () => {
            const value = failure();
            return value && (value.tone === "info" ? "info" : "error");
          };
          const session = () =>
            !note().operation && props.entities && note().sessionRef;
          const sessionOpen = () => {
            const offers = note().actions.filter(({ command }) =>
              command === "session.open"
            );
            return offers.find((action) => action.default) ?? offers[0];
          };
          const actions = () =>
            note().actions.filter((action) => action !== sessionOpen());
          const openControl = (args: unknown, label: string) =>
            sessionTargetOpenControl(
              commands,
              args as Selection,
              label,
              item().delivery.current,
            );
          const detail = createMemo(() => props.detail?.(note()));
          const location = () => note().location;
          const heading = () =>
            note().kind === "info"
              ? note().title
              : failure()?.heading ?? note().title;
          const body = () => {
            const text = failure()?.reason ??
              (!sessionOpen() ? note().body : undefined);
            return text !== heading() ? text : undefined;
          };
          const preview = () => {
            const text = body();
            return text && text.length > 140
              ? `${text.slice(0, 137)}...`
              : text;
          };
          const name = () => failure()?.target.label ?? note().body;
          const subject = () => {
            const label = failure()?.value.facts?.target?.label;
            const loc = location();
            return loc && label &&
                ![loc.project.name, loc.task, loc.session].includes(label)
              ? label
              : undefined;
          };
          const strong = () => (
            <strong class="otk-toast-title otk-control-label" title={heading()}>
              {heading()}
            </strong>
          );
          const targetLabel = (label: () => string) => (
            <Show
              when={sessionOpen()}
              fallback={<span class="otk-control-label">{label()}</span>}
            >
              {(action) => (
                <ActionButton
                  class="otk-toast-target otk-control-label"
                  href={failure()?.target.href}
                  action={openControl(action().args, label())}
                  title={`Open ${label()}`}
                  unoffered={<span>{label()}</span>}
                >
                  {label()}
                </ActionButton>
              )}
            </Show>
          );
          const locationLine = () => (
            <Show when={location()}>
              {(loc) => {
                const project = () => loc().project;
                const sessionLabel = () => notificationSessionLabel(loc());
                return (
                  <MetaRow whole intrinsic class="otk-toast-location">
                    <MetaItem rank={2}>{strong()}</MetaItem>
                    <MetaItem
                      rank={0}
                      required
                      title={project().name}
                      compactInPlace
                    >
                      <span class="otk-toast-project">
                        <ProjectAvatar {...project()} size="compact" />
                        <span class="otk-toast-project-name">
                          {project().name}
                        </span>
                      </span>
                    </MetaItem>
                    <Show when={loc().task}>
                      {(task) => (
                        <MetaItem
                          rank={1}
                          class="otk-toast-task"
                          title={task()}
                        >
                          {sessionLabel() ? task() : targetLabel(task)}
                        </MetaItem>
                      )}
                    </Show>
                    <Show when={sessionLabel()}>
                      {(label) => (
                        <MetaItem
                          rank={3}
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
          const urgent = () => note().kind === "server" ||
            note().lifetime === "sticky" && !!note().operation ||
            note().kind === "error" && !note().operation;
          return (
            <Toast
              id={note().id}
              kind={note().kind}
              signal={signal()}
              onHold={(held) => props.model.hold(note().id, held)}
            >
              <Disclosure
                kind="failureDetails"
                variant="label"
                identity={{ scope: note().id, id: "toast" }}
                label="Details"
                hasContent={() => true}
                focusHome={() => focusControl(stack)}
                layout={(slots) => (
                  <div class="otk-toast-row" ref={slots.frame}>
                    <span class="otk-toast-lead">
                      <Show
                        when={session()}
                        fallback={urgent() || note().kind === "error"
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
                          />
                        )}
                      </Show>
                    </span>
                    <div
                      class="otk-toast-line"
                      role={urgent() ? "alert" : "status"}
                      aria-atomic="true"
                      aria-label={[heading(), notificationBody(note()), body()]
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
                        {locationLine()}
                      </Show>
                    </div>
                    <button
                      {...tooltip(
                        "This notification - remove it from the stack.",
                      )}
                      type="button"
                      class="otk-icon-button otk-toast-close"
                      aria-label="Dismiss notification"
                      onClick={(event) => {
                        const keyboard = event.detail === 0;
                        const buttons = [
                          ...(stack?.querySelectorAll<HTMLButtonElement>(
                            ".otk-toast-close",
                          ) ?? []),
                        ];
                        const index = buttons.indexOf(event.currentTarget);
                        const next = buttons[index + 1] ?? buttons[index - 1];
                        item().delivery.dismiss();
                        if (keyboard) {
                          focusControl(
                            next?.isConnected
                              ? next
                              : more?.isConnected
                              ? more
                              : stack,
                          );
                        }
                      }}
                    >
                      <CloseIcon />
                    </button>
                    <Show
                      when={subject() || preview() ||
                        (failure()?.count ?? 0) > 1}
                    >
                      <div class="otk-toast-more">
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
                    <div class="otk-toast-more" hidden={!slots.open()}>
                      {slots.region()}
                    </div>
                    <Show when={note().context || actions().length}>
                      <div class="otk-toast-more otk-toast-foot">
                        <RequestAge
                          class="otk-toast-age"
                          value={note().context}
                        />
                        <Show when={actions().length}>
                          <div class="otk-toast-foot-actions">
                            <For each={actions()}>
                              {(action) => (
                                <button
                                  class="otk-toast-action"
                                  type="button"
                                  {...tooltip(
                                    action.description ??
                                      `${action.label} - perform this notification action.`,
                                  )}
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
                    <div class="otk-toast-disclosure">{slots.trigger()}</div>
                  </div>
                )}
              >
                {() => (
                  <ScrollRegion axis="y" class="otk-toast-details">
                    <Show when={location()}>
                      <p>{notificationBody(note())}</p>
                    </Show>
                    <Show when={failure()}>
                      {(value) => (
                        <>
                          <p>{value().reason}</p>
                          <Show when={value().recovery}>
                            {(text) => <p>{text()}</p>}
                          </Show>
                          <FailureDetailsFacts failure={value()} />
                        </>
                      )}
                    </Show>
                    {detail()}
                    <Show when={note().createdAt}>
                      {(time) => <Clock at={time()} />}
                    </Show>
                  </ScrollRegion>
                )}
              </Disclosure>
            </Toast>
          );
        }}
      </For>
    </section>
  );
}
