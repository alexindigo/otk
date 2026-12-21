// SPDX-License-Identifier: LGPL-3.0-only
import { observeTime } from "@otk/client";
import { DEFAULT_PREFS } from "@otk/protocol";
import { createMemo, createSignal, onCleanup } from "solid-js";
import ActivityGroup from "../../components/ActivityGroup.tsx";
import Clock, {
  ClockDayContext,
  localDayStart,
} from "../../components/Clock.tsx";
import { TurnPathRow } from "../../components/TurnPath.tsx";
import "../../components/SessionView.css" with { type: "text" };

const at = Date.parse("2026-01-10T12:34:00Z");

function ClockTick(props: { contextual: boolean }) {
  const [now, setNow] = createSignal(Date.now());
  onCleanup(observeTime(1000, setNow));
  const today = createMemo(() => localDayStart(now()));
  return props.contextual
    ? (
      <ClockDayContext value={today}>
        <Clock at={at} data-record-time="clock-tick" />
      </ClockDayContext>
    )
    : <Clock at={at} relativeTo={now()} data-record-time="clock-tick" />;
}

function ClockLayout() {
  const first = Date.parse("2025-12-10T16:25:31.871Z");
  const last = Date.parse("2025-12-11T00:05:00Z");
  const today = () => localDayStart(at);
  return (
    <ClockDayContext value={today}>
      <section class="otk-session-view" style={{ "min-block-size": "12rem" }}>
        <div class="otk-transcript-viewport">
          <div class="otk-messages">
            <div class="otk-message-flow">
              <ActivityGroup
                group={{
                  key: "clock-range",
                  members: ["clock-range"],
                  title: "Activity",
                  revision: 1,
                  time: { first, last },
                }}
                prefs={DEFAULT_PREFS}
                body={() => <p>Activity details</p>}
              />
              <TurnPathRow
                kind="tool"
                stop={{
                  id: "clock-stop",
                  kind: "tool",
                  label: "Read file",
                  preview: "Read file",
                  startedAt: first,
                  durationMs: 65_000,
                }}
              >
                <Clock at={first} precise data-record-time="clock-precise" />
              </TurnPathRow>
            </div>
          </div>
        </div>
      </section>
    </ClockDayContext>
  );
}

export default function Scene() {
  const mode = new URLSearchParams(location.search).get("mode");
  return mode === "layout"
    ? <ClockLayout />
    : <ClockTick contextual={mode === "context"} />;
}
