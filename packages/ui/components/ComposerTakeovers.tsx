// SPDX-License-Identifier: LGPL-3.0-only
import { META_SEPARATOR, sessionComposerLink, taskHelpers } from "@otk/client";
import "./ComposerTakeovers.css" with { type: "text" };
import ScrollRegion from "./ScrollRegion.tsx";
import { createEffect, createMemo, type Element, For, Show } from "solid-js";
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
import { RequestReopen } from "./RequestDismiss.tsx";
import { POPOVER_BOUNDS } from "./surface/Popover.tsx";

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
    takeoverNotice?: () => Element;
    focusNotice?(): void;
    hasDraft?: boolean;
    suspended?: boolean;
  },
): Element {
  const { takeovers } = useUiRegistries(), session = useSessionPorts();
  const { commands, keyboard } = useCommandPorts();
  let activity: HTMLDivElement | undefined;
  const focusHome = () => {
    focusControl(activity, { focusVisible: false });
  };
  const shells = () => session.shells?.();
  const title = (id: string) =>
    session.entry(id)?.title ?? "Session unavailable";
  const trail = () => session.trail?.();
  const entities = () => session.entities?.();
  const helpers = createMemo(() => {
    const store = entities(), key = trail()?.task;
    return store && taskHelpers(store, key);
  });
  const link = () => sessionComposerLink(entities(), session.sessionID());
  const available = () => takeovers.available(session.supports);
  const activeTakeovers = createMemo(() =>
    available().filter((item) => item.active?.(session) ?? true)
  );
  const active = () => activeTakeovers().length > 0;
  const suspended = () => active() || !!props.suspended;
  const first = () => activeTakeovers()[0]?.id;
  createEffect(active, (open, previous) => {
    if (!open && previous) keyboard?.focusOwner.composer("takeover-closed");
  });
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
      <Show
        when={hasComposer() || active() || link() !== "none"}
      >
        <div
          class="otk-composer-dock"
          data-composer-layout={layout()}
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
                    <Subagents
                      task={trail()?.task}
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
            <RequestReopen />
          </div>
          <div class="otk-composer-slot">
            <ComposerFrame
              hidden={layout() !== "prompt"}
              contentHidden={!hasComposer()}
              takeover={active()}
              inert={suspended()}
            >
              {hasComposer() && props.children?.(suspended)}
            </ComposerFrame>
            <For each={available()} keyed={(item) => item.id}>
              {(item) =>
                item().component({
                  get notice() {
                    return item().id === first()
                      ? props.takeoverNotice ?? props.notice
                      : undefined;
                  },
                  focusNotice: () => props.focusNotice?.(),
                  opened: (home) => {
                    if (item().id === first()) {
                      keyboard?.focusOwner.takeoverOpened(home);
                    }
                  },
                })}
            </For>
          </div>
        </div>
      </Show>
    </ComposerProvider>
  );
}
