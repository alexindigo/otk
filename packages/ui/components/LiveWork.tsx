// SPDX-License-Identifier: LGPL-3.0-only
import "./LiveWork.css" with { type: "text" };
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import {
  ActivityPresence,
  countLabel,
  META_SEPARATOR,
  observeLiveSeconds,
  segmentTime,
  sessionShellsState,
  unknownTime,
} from "@otk/client";
import type { RunningShells } from "@otk/protocol";
import { entityKey } from "@otk/protocol";
import TimeValue from "./TimeValue.tsx";
import TimeText from "./TimeText.tsx";
import EntityPill from "./EntityPill.tsx";
import ChromeMeta from "./ChromeMeta.tsx";
import { TerminalIcon } from "./ChromeIcons.tsx";
import LiveCount, { LIVE_COUNT_TRIGGER } from "./LiveCount.tsx";
import ScrollRegion from "./ScrollRegion.tsx";
import ProgressStatus from "./ProgressStatus.tsx";
import TerminateButton, { bindWorkTermination } from "./TerminateButton.tsx";
import Popover, { type PopoverControl } from "./surface/Popover.tsx";
import { useOptionalSessionPorts } from "../registries/session.tsx";
import { scopedEntityFacts } from "../entity-facts.ts";
import { solidState } from "../state/binding.ts";

/** Shell work only. D67's sub-session inventory has one separate Menu view. */
export default function LiveWork(
  props: { shells?: RunningShells; sessionID: string; focusHome(): void },
) {
  const session = useOptionalSessionPorts();
  const termination = bindWorkTermination(
    () => session?.liveWork,
    "shell",
    "shell",
  );
  const count = () => props.shells?.count ?? 0;
  const state = () =>
    session?.entities
      ? sessionShellsState(
        session.entities(),
        entityKey("session", props.sessionID),
      )
      : count()
      ? "items"
      : "empty";
  const label = () => countLabel(count(), "shell");
  const presence = new ActivityPresence(solidState);
  let popover: PopoverControl | undefined;
  createEffect(state, (value) => {
    if (value !== "loading") presence.publish(value === "items" ? 1 : 0);
  });
  createEffect(() => presence.retiring, (retiring) => {
    if (retiring) popover?.close(props.focusHome);
  });
  const [now, setNow] = createSignal(Date.now());
  let releaseClock: (() => void) | undefined;
  const stop = () => releaseClock?.();
  onCleanup(stop);
  return (
    <Show when={presence.mounted}>
      <Popover
        tooltip={state() === "loading"
          ? "Loading running shells"
          : "Running shells - open the list of active shell commands."}
        class="otk-live-work"
        triggerClass={`${LIVE_COUNT_TRIGGER} otk-live-work-trigger`}
        label="Running shells"
        triggerLabel={state() === "loading"
          ? "Loading running shells"
          : `Running work: ${label()}`}
        title="Running shells"
        size="content"
        place="bounds-end"
        control={(control) => popover = control}
        onOpen={() => {
          presence.opened();
          stop();
          releaseClock = observeLiveSeconds(setNow);
        }}
        onClose={() => {
          stop();
          presence.closed();
        }}
        trigger={
          <LiveCount
            icon={TerminalIcon}
            parts={[{
              id: "shells",
              count: count(),
              lamp: props.shells,
            }]}
          />
        }
      >
        <ScrollRegion
          class="otk-live-work-list"
          role="list"
          aria-label="Running shells"
        >
          <Show when={state() === "loading"}>
            <ProgressStatus text="Loading shells..." />
          </Show>
          <For each={props.shells?.items} keyed={(item) => item.id}>
            {(item) => {
              const name = () => item().title || item().label;
              const duration = () =>
                segmentTime({
                  start: item().startedAt,
                  end: now(),
                });
              const stalled = () =>
                segmentTime({ start: item().stalledSince, end: now() });
              return (
                <div
                  class="otk-live-work-item"
                  role="listitem"
                  data-running-work={`shell/${item().id}`}
                >
                  <EntityPill
                    label={item().label}
                    facts={scopedEntityFacts(session, {
                      sessionID: props.sessionID,
                    })}
                  />
                  <span
                    class="otk-live-work-title otk-control-label"
                    title={item().command ?? item().title}
                  >
                    {item().title}
                  </span>
                  <ChromeMeta
                    class="otk-live-work-elapsed"
                    aria-label="Running for"
                  >
                    <Show
                      when={duration()}
                      fallback={
                        <TimeValue
                          value={unknownTime(
                            "The native start time was not recorded.",
                          )}
                        />
                      }
                    >
                      {(time) => (
                        <>
                          Running for <TimeText time={time()} />
                        </>
                      )}
                    </Show>
                    <Show when={stalled()}>
                      {(time) => (
                        <>
                          {META_SEPARATOR}No output for{" "}
                          <TimeText time={time()} />
                        </>
                      )}
                    </Show>
                  </ChromeMeta>
                  <Show when={termination.available(item().id)}>
                    <div class="otk-live-work-terminate">
                      <TerminateButton
                        action={termination.action(item().id, name())}
                        name={name()}
                        busy={termination.busy(item().id)}
                      />
                    </div>
                  </Show>
                </div>
              );
            }}
          </For>
        </ScrollRegion>
      </Popover>
    </Show>
  );
}
