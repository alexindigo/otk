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
  helperCountParts,
  helperCountsLabel,
  helperDisposition,
  lamp,
  type LiveWorkOwner,
  taskHelpersState,
  unknownTime,
} from "@otk/client";
import {
  entityKey,
  type HelperDisposition,
  type TaskHelpers,
} from "@otk/protocol";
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
  const grouped = createMemo(() => {
    const byState: Record<HelperDisposition, string[]> = {
      running: [],
      needsYou: [],
      finished: [],
      opened: [],
    };
    const store = entities();
    if (store) {
      for (const id of helpers()?.ids ?? []) {
        const disposition = helperDisposition(store, entityKey("session", id));
        if (disposition) byState[disposition].push(id);
      }
    }
    return helperCountParts(counts()).map((group) => ({
      ...group,
      ids: byState[group.kind],
    }));
  });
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
    ((counts()?.finished ?? 0) > 0 || (counts()?.opened ?? 0) > 0);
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
      tooltip="Finished subagents - mark the finished entries as seen and clear them from this list."
      pendingLabel="Clearing..."
    >
      <CheckAllIcon />
      <span class="otk-control-label">Clear finished</span>
    </ActionButton>
  );
  return (
    <Show when={presence.mounted}>
      <Menu
        tooltip="Subagents - open the list of running helpers and those needing your attention."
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
          <Show
            when={state() !== "loading"}
            fallback={<ProgressStatus text="Loading subagents..." />}
          >
            <LiveCount
              icon={RobotIcon}
              parts={helperCountParts(counts()).map((part) => ({
                id: part.kind,
                count: part.count,
                lamp: helpers()?.lamps?.groups[part.kind],
              }))}
            />
          </Show>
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
                      state={lamp(helpers()?.lamps?.groups[group().kind])}
                    />
                    {group().title} {group().count}
                  </ChromeMeta>
                </div>
                <For each={group().ids}>
                  {(id) => {
                    const key = entityKey("session", id);
                    const evidence = () => {
                      const store = entities();
                      return store && !store.isStale
                        ? store.get(key)
                        : undefined;
                    };
                    const clock = createMemo(() =>
                      helperClock(evidence(), now())
                    );
                    return (
                      <div class="otk-subagent-row" data-subagent={id}>
                        <div class="otk-subagent-navigation">
                          <ActionButton
                            action={props.openAction(id)}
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
                                state={lamp(entities(), key)}
                              />
                              <span
                                class="otk-control-label"
                                title={props.title(id)}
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
                          </MetaRow>
                        </div>
                        <div class="otk-subagent-terminate">
                          <Show when={group().kind === "running"}>
                            <TerminateButton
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
