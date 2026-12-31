// SPDX-License-Identifier: LGPL-3.0-only
import type { SilentTurnFold, TurnPathStop } from "@otk/client";
import TurnPathFold, {
  TurnPathStepFold,
} from "../../components/TurnPathFold.tsx";

const start = Date.parse("2026-12-29T13:29:00-08:00");
const stops: TurnPathStop[] = [
  {
    id: "a",
    kind: "tool-search",
    label: "Search",
    preview: "Search",
    startedAt: start,
    durationMs: 1000,
  },
  {
    id: "b",
    kind: "error",
    label: "Failed read",
    preview: "Failed read",
    startedAt: start + 50000,
  },
  {
    id: "c",
    kind: "permission-allowed",
    label: "Allowed",
    preview: "Allowed",
    startedAt: start + 70000,
  },
  {
    id: "d",
    kind: "tool",
    label: "Write",
    preview: "Write",
    startedAt: start + 100000,
    durationMs: 4100,
  },
];
const turn = {
  key: "turn",
  rowKeys: [],
  startedAt: start,
  durationMs: 3000,
  actions: 1,
  errors: 0,
  badges: [],
};
const fold: SilentTurnFold = {
  key: "fold",
  rowKeys: [],
  stops: [],
  startedAt: start,
  durationMs: 6000,
  turns: [turn, { ...turn, key: "turn2" }],
  actions: 2,
  errors: 0,
  badges: [],
};

/** Browser-only consumer for fold timing, disclosure help and gutter geometry. */
export default function Scene() {
  return (
    <section
      id="fold-timing-scene"
      style={{
        "container": "session-view / inline-size",
        "width": "1400px",
        "margin-block-start": "150px",
      }}
    >
      <div style={{ "margin-inline-start": "300px" }}>
        <div id="steps">
          <TurnPathStepFold
            owner="steps"
            stops={stops}
            connectAbove
            connectBelow
          >
            {() => <span>Step content</span>}
          </TurnPathStepFold>
        </div>
        <div id="turns">
          <TurnPathFold
            fold={fold}
            messageIDs={[]}
            connectAbove
            connectBelow
            showCost={false}
            renderRow={() => <span>Turn content</span>}
          />
        </div>
      </div>
    </section>
  );
}
