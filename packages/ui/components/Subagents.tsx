// SPDX-License-Identifier: LGPL-3.0-only
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  onCleanup,
  Show,
} from "solid-js";
import {
  type ActionControl,
  ActivityPresence,
  type EntityStateStore,
  helperClock,
  helperCountsLabel,
  helperRoster,
  helperShellSummary,
  lamp,
  lampRunning,
  type LiveWorkOwner,
  segmentTime,
  taskHelpersState,
  unknownTime,
} from "@otk/client";
import { entityKey, type TaskHelpers } from "@otk/protocol";
import { ownedCommand, useCommandPorts } from "../keyboard/context.tsx";
import { scopedEntityFacts } from "../entity-facts.ts";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { solidState } from "../state/binding.ts";
import ActionButton from "./ActionButton.tsx";
import TerminateButton, { bindWorkTermination } from "./TerminateButton.tsx";
import StatusLight from "./StatusLight.tsx";
import LiveCount, { LIVE_COUNT_TRIGGER } from "./LiveCount.tsx";
import { CheckAllIcon, RobotIcon } from "./ChromeIcons.tsx";
import SelectionContent from "./SelectionContent.tsx";
import ChromeMeta, { MetaItem, MetaRow } from "./ChromeMeta.tsx";
import EntityPill from "./EntityPill.tsx";
import TimeValue from "./TimeValue.tsx";
import TimeText from "./TimeText.tsx";
import Menu from "./surface/Menu.tsx";
import { useMenuItem } from "./surface/menu-registry.ts";
import ProgressStatus from "./ProgressStatus.tsx";
import type { PopoverControl } from "./surface/Popover.tsx";
import { selection } from "./selection.ts";
import "./Subagents.css" with { type: "text" };

/** D67: the composer's single view of the entity owner's D66 helper inventory. */
export default function Subagents(
  props: {
    task?: string;
    helpers?: TaskHelpers;
    current: string;
    entities?: EntityStateStore;
    title(id: string): string;
    agent(id: string): string | undefined;
    openAction(id: string): ActionControl;
    owner?: LiveWorkOwner;
    focusHome(): void;
  },
) {
  const session = useOptionalSessionPorts();
  const helpers = () => props.helpers;
  const counts = () => helpers()?.counts;
  const state = () =>
    props.entities
      ? taskHelpersState(props.entities, props.task)
      : helpers()?.ids.length
      ? "items"
      : "empty";
  const presence = new ActivityPresence(solidState);
  let menu: PopoverControl | undefined;
  createEffect(state, (state) => {
    if (state !== "loading") presence.publish(state === "items" ? 1 : 0);
  });
  createEffect(() => presence.retiring, (retiring) => {
    if (retiring) menu?.close(props.focusHome);
  });
  const entities = () => props.entities;
  const grouped = createMemo(() => helperRoster(helpers()));
  const headingID = createUniqueId();
  const [now, setNow] = createSignal(Date.now());
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => clearInterval(timer);
  onCleanup(stop);
  const termination = bindWorkTermination(
    () => props.owner,
    "helper",
    "subagent",
  );
  const ports = useCommandPorts();
  const clearCommand = `subagents.clearFinished@${createUniqueId()}`;
  const task = () => props.task ? entities()?.get(props.task)?.id : undefined;
  const canClear = () =>
    !!task() && !!session?.clearFinished &&
    (counts()?.finished ?? 0) > 0;
  ownedCommand(ports, {
    id: clearCommand,
    title: "Clear finished subagents",
    category: "Session",
    scope: "control",
    availability: () =>
      canClear() ? { available: true } : {
        available: false,
        hidden: true,
        reason: "No finished subagents",
      },
    run: () => session?.clearFinished?.(task()!),
  });
  const clear = ports.commands.control(clearCommand, undefined, {
    target: { label: "Finished subagents" },
    // The port resolves only when the published change is observed.
    shown: () => true,
    unshown: "The finished subagents are still listed.",
    recovery: "Try again; if it keeps failing, reload OTK",
  });
  const clearTitle = (bind: (button: HTMLElement) => void) => (
    <ActionButton
      ref={bind}
      class="otk-subagents-clear"
      action={clear}
      tooltip="Mark finished subagents as seen. Opened subagents stay listed until closed."
      pendingLabel="Clearing..."
      status="slot"
    >
      <CheckAllIcon size="compact" />
      <span class="otk-control-label">Clear finished</span>
    </ActionButton>
  );
  return (
    <Show when={presence.mounted}>
      <Menu
        tooltip={state() === "loading"
          ? "Loading subagents"
          : "Subagents - open the list of active, unseen, and explicitly opened helpers."}
        class="otk-subagents"
        place="bounds-end"
        triggerClass={`${LIVE_COUNT_TRIGGER} otk-subagents-trigger`}
        label="Subagents"
        title="Subagents"
        titleAction={canClear() ? clearTitle : undefined}
        triggerLabel={state() === "loading"
          ? "Loading subagents"
          : `Subagents: ${helperCountsLabel(counts())}`}
        size="fit"
        control={(control) => menu = control}
        dismissOnAction={false}
        onOpen={() => {
          presence.opened();
          stop();
          setNow(Date.now());
          timer = setInterval(() => setNow(Date.now()), 1000);
        }}
        onClose={() => {
          stop();
          presence.closed();
        }}
        trigger={
          <LiveCount
            icon={RobotIcon}
            parts={grouped().map((part) => ({
              id: part.kind,
              count: part.count,
              lamp: part.lamp,
            }))}
          />
        }
      >
        <div class="otk-subagent-list" role="presentation">
          <Show when={state() === "loading"}>
            <ProgressStatus text="Loading subagents..." />
          </Show>
          <For each={grouped()} keyed={(group) => group.kind}>
            {(group) => (
              <div
                class="otk-subagent-group"
                role="group"
                aria-labelledby={`${headingID}-${group().kind}`}
              >
                <div class="otk-subagent-heading">
                  <ChromeMeta id={`${headingID}-${group().kind}`}>
                    <StatusLight
                      small
                      state={lamp(group().lamp)}
                      running={lampRunning(group().lamp)}
                    />
                    {group().title} {group().count}
                  </ChromeMeta>
                </div>
                <For each={group().ids} keyed={(id) => id}>
                  {(item) => {
                    // The key is the immutable identity for this row's lifetime.
                    const id = item();
                    const key = entityKey("session", id);
                    const menuItem = useMenuItem({
                      label: () => props.title(id),
                      available: () =>
                        props.openAction(id).availability().available,
                    });
                    const evidence = () => {
                      const store = entities();
                      return store && !store.isStale
                        ? store.get(key)
                        : undefined;
                    };
                    const clock = createMemo(() =>
                      helperClock(evidence(), now())
                    );
                    const shell = createMemo(() =>
                      helperShellSummary(evidence())
                    );
                    const stalled = () =>
                      segmentTime({ start: shell()?.stalledSince, end: now() });
                    return (
                      <div class="otk-subagent-row" data-subagent={id}>
                        <div class="otk-subagent-navigation">
                          <ActionButton
                            action={props.openAction(id)}
                            menuItem={menuItem}
                            selection={selection({
                              class: "otk-subagent-name",
                              kind: "current",
                              selected: props.current === id,
                            })}
                            attributes={{
                              "data-otk-selection": "vertical",
                            }}
                            onShown={() => menu?.close()}
                          >
                            <SelectionContent>
                              <StatusLight
                                small
                                state={lamp(group().lamp)}
                                running={lampRunning(entities(), key)}
                              />
                              <span
                                class="otk-control-label"
                                title={shell()?.command ?? props.title(id)}
                              >
                                {props.title(id)}
                              </span>
                            </SelectionContent>
                          </ActionButton>
                        </div>
                        <div class="otk-subagent-meta">
                          <MetaRow whole intrinsic class="otk-subagent-facts">
                            <MetaItem rank={2} class="otk-subagent-agent">
                              <Show when={props.agent(id)}>
                                {(agent) => (
                                  <EntityPill
                                    label={agent()}
                                    facts={scopedEntityFacts(session, {
                                      sessionID: id,
                                    })}
                                  />
                                )}
                              </Show>
                            </MetaItem>
                            <MetaItem rank={1}>
                              <ChromeMeta
                                class="otk-subagent-time"
                                aria-label={group().kind === "needsYou"
                                  ? "Waiting for you"
                                  : undefined}
                              >
                                <Show
                                  when={clock()}
                                  fallback={
                                    <TimeValue
                                      value={unknownTime(
                                        "The native execution start and finish times are not available.",
                                      )}
                                    />
                                  }
                                >
                                  {(value) => (
                                    <TimeText
                                      time={value().time}
                                      suffix={value().ago ? "ago" : undefined}
                                    />
                                  )}
                                </Show>
                              </ChromeMeta>
                            </MetaItem>
                            <Show when={stalled()}>
                              {(time) => (
                                <MetaItem rank={3}>
                                  <ChromeMeta>
                                    No output for <TimeText time={time()} />
                                  </ChromeMeta>
                                </MetaItem>
                              )}
                            </Show>
                          </MetaRow>
                        </div>
                        <div class="otk-subagent-terminate">
                          <Show when={group().kind === "running"}>
                            <TerminateButton
                              menuItem
                              action={termination.action(id, props.title(id))}
                              name={props.title(id)}
                              busy={termination.busy(id)}
                            />
                          </Show>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </div>
            )}
          </For>
        </div>
      </Menu>
    </Show>
  );
}
