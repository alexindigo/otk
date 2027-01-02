// SPDX-License-Identifier: LGPL-3.0-only
import {
  absentReplyText,
  attentionRequestKind,
  META_SEPARATOR,
  requestRefusal,
  resolveSubagentsTaskKey,
  sessionComposerLink,
  taskHelpers,
} from "@otk/client";
import "./ComposerTakeovers.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { createMemo, type Element, For, Show } from "solid-js";
import { useUiRegistries } from "../registries/context.tsx";
import { useSessionPorts } from "../registries/session.tsx";
import ContentSlot from "./ContentSlot.tsx";
import { ComposerProvider } from "../registries/composer.tsx";
import { useCommandPorts } from "../keyboard/context.tsx";
import { focusControl } from "../keyboard/focus.ts";
import LiveWork from "./LiveWork.tsx";
import LiveLink from "./LiveLink.tsx";
import Subagents from "./Subagents.tsx";
import { sessionSelectionControl } from "./session-open.ts";
import ChromeMeta from "./ChromeMeta.tsx";
import CollapsedTakeover from "./CollapsedTakeover.tsx";
import { collapsedRequest } from "./collapsed-request.ts";
import { bindRequestResponse } from "./request-response.ts";
import ActionButton from "./ActionButton.tsx";
import { POPOVER_BOUNDS } from "./surface/Popover.tsx";
import ComposerTakeover from "./prompt/ComposerTakeover.tsx";
import type { TakeoverDefinition } from "../registries/shell.ts";

export function InlineTakeovers(
  props: { items: readonly TakeoverDefinition[] },
): Element {
  const { keyboard } = useCommandPorts();
  return (
    <For each={props.items} keyed={(item) => item.id}>
      {(item) => (
        <div class="otk-inline-takeover-slot">
          {item().component({
            opened: (home) => keyboard?.focusOwner.takeoverOpened(home),
          })}
        </div>
      )}
    </For>
  );
}

/** The prompt frame can join a notice above its input without adding a dock. */
export function ComposerFrame(props: {
  hidden?: boolean;
  contentHidden?: boolean;
  inert?: boolean;
  takeover?: boolean;
  notice?: Element;
  children: Element;
}): Element {
  return (
    <div
      class={["otk-composer-frame", { "is-joined": !!props.notice }]}
      hidden={props.hidden}
    >
      {props.notice}
      <ScrollRegion
        class="otk-composer"
        data-takeover={props.takeover ? "true" : "false"}
        inert={props.inert}
        hidden={props.contentHidden}
      >
        <div class="otk-composer-body">{props.children}</div>
      </ScrollRegion>
    </div>
  );
}

export default function ComposerTakeovers(
  props: {
    children?: (suspended: () => boolean) => Element;
    notice?: () => Element;
    frameNotice?: Element;
    discardDraft?: import("@otk/client").ActionControl;
    takeoverNotice?: () => Element;
    focusNotice?(): void;
    hasDraft?: boolean;
    hideDestination?: boolean;
    suspended?: boolean;
  },
): Element {
  const { takeovers } = useUiRegistries(), session = useSessionPorts();
  const { commands, keyboard } = useCommandPorts();
  const hidden = bindRequestResponse(function hiddenRequests() {
    return session.requests?.dismissed(session.sessionID(), session.entry).map((
      row,
    ) => ({ ...row })) ?? [];
  }, (listener) => session.requests?.subscribe(listener) ?? (() => {}));
  const absent = bindRequestResponse(
    () =>
      session.requests?.absentReplies(session.sessionID(), session.entry) ?? [],
    (listener) => session.requests?.subscribe(listener) ?? (() => {}),
  );
  function showRequest(kind: import("@otk/client").RequestKind, id: string) {
    session.requests?.show(kind, id);
  }
  async function dismissQuestion(requestID: string) {
    await (session.replyQuestion?.({ requestID }) ??
      commands.run("question.reply", { requestID })).catch(() => {
        // The request owner publishes the refusal in the collapsed frame.
      });
  }
  let activity: HTMLDivElement | undefined;
  const focusHome = () => {
    focusControl(activity, { focusVisible: false });
  };
  const shells = () => session.shells?.();
  const title = (id: string) =>
    session.entry(id)?.title ?? "Session unavailable";
  const trail = () => session.trail?.();
  const entities = () => session.entities?.();
  const taskKey = createMemo(() =>
    resolveSubagentsTaskKey(entities(), session.sessionID(), trail()?.task)
  );
  const helpers = createMemo(() => {
    const store = entities();
    return store && taskHelpers(store, taskKey());
  });
  const link = () => sessionComposerLink(entities(), session.sessionID());
  const composerTakeovers = createMemo(() =>
    takeovers.available(session.supports).filter((item) =>
      item.placement !== "inline"
    )
  );
  const activeTakeovers = createMemo(() =>
    composerTakeovers().filter((item) => item.active?.(session) ?? true)
  );
  const active = () => activeTakeovers().length > 0;
  const suspended = () => active() || !!props.suspended;
  const first = () => activeTakeovers()[0]?.id;
  const docks = createMemo(() =>
    composerTakeovers().map((item) => ({
      id: item.id,
      render: () =>
        item.component({
          get notice() {
            return item.id === first()
              ? props.takeoverNotice ?? props.notice
              : undefined;
          },
          focusNotice: () => props.focusNotice?.(),
          opened: (home) => {
            if (item.id === first()) keyboard?.focusOwner.takeoverOpened(home);
          },
        }),
    }))
  );
  const hasComposer = () => !!props.children;
  // Public layout state: the session pane may center its empty prompt, but
  // an active takeover is session content and occupies the docked slot.
  const layout = () =>
    active() ? "takeover" : hasComposer() ? "prompt" : "activity";
  const target = () =>
    session.composerTarget?.() ??
      {
        session: session.entry(session.sessionID())?.title ??
          session.sessionID(),
      };
  return (
    <ComposerProvider draftKept={() => hasComposer() && !!props.hasDraft}>
      <div
        class="otk-composer-dock"
        hidden={!hasComposer() && !active() && !hidden().length &&
          link() === "none"}
        data-composer-layout={layout()}
        data-waiting-execution={props.hideDestination ? "" : undefined}
        data-composer-stacked={activeTakeovers().length > 1
          ? "true"
          : undefined}
      >
        <div class="otk-composer-activity-slot">
          <div
            class="otk-composer-activity"
            role="region"
            aria-label="Message destination"
            tabindex={-1}
            ref={(region) => activity = region}
          >
            <div class={["otk-composer-activity-line", POPOVER_BOUNDS]}>
              <div class="otk-composer-route">
                <span
                  class="otk-composer-target"
                  title={[target().task, target().session].filter(Boolean)
                    .join(
                      ": ",
                    )}
                >
                  <Show when={target().task}>
                    {(task) => (
                      <>
                        <ChromeMeta class="otk-composer-task otk-control-label">
                          {task()}
                        </ChromeMeta>
                        <ChromeMeta class="otk-composer-separator">
                          {META_SEPARATOR}
                        </ChromeMeta>
                      </>
                    )}
                  </Show>
                  <ChromeMeta class="otk-composer-destination otk-control-label">
                    {target().session}
                  </ChromeMeta>
                </span>
              </div>
              <div class="otk-composer-live-slot">
                <div class="otk-composer-activity-rail">
                  <LiveLink state={link()} />
                </div>
                <div class="otk-composer-live-controls">
                  <Show when={props.discardDraft}>
                    {(action) => (
                      <ActionButton
                        action={action()}
                        class="otk-action-compact"
                        tooltip="Discard this draft session"
                      >
                        Discard
                      </ActionButton>
                    )}
                  </Show>
                  <Subagents
                    task={taskKey()}
                    helpers={helpers()}
                    current={session.sessionID()}
                    entities={entities()}
                    owner={session.liveWork}
                    focusHome={focusHome}
                    title={title}
                    agent={(id) => session.entry(id)?.agent}
                    openAction={(id) =>
                      sessionSelectionControl(commands, {
                        sidecarId: session.failureTarget?.().sidecarId ?? "",
                        sessionID: id,
                      }, title(id))}
                  />
                  <LiveWork
                    shells={shells()}
                    sessionID={session.sessionID()}
                    focusHome={focusHome}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
        <ScrollRegion
          frameClass="otk-composer-feedback"
          hidden={!hasComposer() || active() || !props.notice}
        >
          <ContentSlot content={!active() ? props.notice : undefined} />
        </ScrollRegion>
        <div class="otk-composer-reopen">
          <For each={absent()} keyed={(row) => row.id}>
            {(row) => (
              <Show when={row().permission ?? row().question}>
                {(request) => (
                  <CollapsedTakeover
                    request={request()}
                    entities={entities()}
                    resolvedAbsent={{ input: absentReplyText(row()) }}
                  />
                )}
              </Show>
            )}
          </For>
          <For each={hidden()} keyed={(row) => row.id}>
            {(row) => (
              <Show when={collapsedRequest(row())}>
                {(request) => (
                  <CollapsedTakeover
                    request={request()}
                    entities={entities()}
                    feedback={row().response?.state === "sending"
                      ? { kind: "pending", text: "Dismissing question..." }
                      : requestRefusal(row().response)}
                    dismissDisabled={row().response?.state === "sending" ||
                      session.connected?.() === false}
                    onShow={() =>
                      showRequest(attentionRequestKind(request()), row().id)}
                    onDismiss={"questions" in request()
                      ? () => void dismissQuestion(row().id)
                      : undefined}
                  />
                )}
              </Show>
            )}
          </For>
        </div>
        <ComposerTakeover
          docks={docks()}
          composer={
            <ComposerFrame
              hidden={layout() !== "prompt"}
              contentHidden={!hasComposer()}
              notice={props.frameNotice}
              takeover={active()}
              inert={suspended()}
            >
              {hasComposer() && props.children?.(suspended)}
            </ComposerFrame>
          }
        />
      </div>
    </ComposerProvider>
  );
}
