// SPDX-License-Identifier: LGPL-3.0-only
import { createSignal } from "solid-js";
import {
  type ActivityGroup as ActivityGroupData,
  elapsed,
  type MessagePresentation,
  tokenCount,
} from "@otk/client";
import { DEFAULT_PREFS, type Message as MessageData } from "@otk/protocol";
import ActivityGroup from "../../components/ActivityGroup.tsx";
import { MetaText } from "../../components/ChromeMeta.tsx";
import Message from "../../components/Message.tsx";
import {
  MetaItem,
  MetaRow,
  type MetaRowItem,
} from "../../components/MetaRow.tsx";
import ScrollRegion from "../../components/ScrollRegion.tsx";
import SidebarRow from "../../components/SidebarRow.tsx";
import StatusLight from "../../components/StatusLight.tsx";
import type { LightState } from "../../components/status-light.ts";
import { TurnPathRow } from "../../components/TurnPath.tsx";
import { TurnPathStepFold } from "../../components/TurnPathFold.tsx";
import WorkStrip from "../../components/WorkStrip.tsx";
import { workRuns } from "../../components/work-log.ts";
import { useUiRegistries } from "../../registries/context.tsx";
import { registerTextPart } from "../../components/parts/TextPart.tsx";

const at = Date.parse("2026-01-10T12:34:00Z");

const assistantMessage: MessageData = {
  id: "msg-stability",
  sessionID: "ses-stability",
  role: "assistant",
  agent: "build",
  model: { provider: "fixture", model: "fixture-1" },
  time: { created: at - 5000, completed: at },
  tokens: {
    input: 800,
    output: 400,
    reasoning: 0,
    cache: { read: 0, write: 0 },
  },
  cost: 0.01,
  interrupted: false,
  parts: [{
    kind: "text",
    id: "part-stability",
    synthetic: false,
    blocks: [{
      b: "paragraph",
      inline: [{ i: "text", text: "Stability check reply." }],
    }],
  }],
};

const noopAction = () => ({
  availability: () => ({ available: true as const }),
  subscribe: () => () => {},
  run: () => Promise.resolve({ kind: "shown" as const }),
});

export default function Scene() {
  const registry = useUiRegistries();
  registerTextPart(registry.parts);

  const [workTick, setWorkTick] = createSignal(0);
  const [messageTick, setMessageTick] = createSignal(0);
  const [sidebarTick, setSidebarTick] = createSignal(0);
  const [metaTextTick, setMetaTextTick] = createSignal(0);
  const [metaRowWidth, setMetaRowWidth] = createSignal(360);
  const [metaItemsReversed, setMetaItemsReversed] = createSignal(false);
  const [metaItemRequired, setMetaItemRequired] = createSignal(true);
  const [metaItemPresent, setMetaItemPresent] = createSignal(true);
  const [geomCount, setGeomCount] = createSignal(0);
  const [lampState, setLampState] = createSignal<LightState>("none");
  const [groupTick, setGroupTick] = createSignal(0);
  const [turnTick, setTurnTick] = createSignal(0);
  const [beadClicks, setBeadClicks] = createSignal(0);

  let scrollEl: HTMLElement | undefined;

  const currentWorkRuns = () => {
    const step = workTick();
    return workRuns({
      parts: [
        { kind: "meta", id: "p-think" },
        { kind: "meta", id: "p-read" },
        { kind: "meta", id: "p-edit" },
      ],
      terminal: false,
      now: 2000 + step * 1000,
      presentation: (part) =>
        part.id === "p-think"
          ? {
            work: { start: 1000, end: 1400 },
            run: { lane: "thinking", label: "Thought" },
          }
          : part.id === "p-read"
          ? {
            work: { start: 1400, end: 1900 },
            run: { label: "Read file" },
          }
          : {
            work: { start: 1900 },
            run: { label: "Edit file" },
          },
    });
  };

  const currentPresentation = (): MessagePresentation => {
    const step = messageTick();
    return {
      streaming: false,
      progress: false,
      facts: [
        `${step + 1} calls`,
        tokenCount(1200 + step * 100),
      ],
    };
  };

  const currentGroup = (): ActivityGroupData => ({
    key: "activity:stability",
    members: ["m1"],
    title: "Background checks",
    interval: false,
    silent: false,
    breakouts: [],
    revision: groupTick(),
  });
  const renderGroupStatus = () => (
    <MetaItem rank={1}>
      <span data-ag-status>status {groupTick()}</span>
    </MetaItem>
  );
  const renderRegistryPrimary = () => (
    <button type="button" data-registry-focus>Primary fact</button>
  );
  const renderRegistryOptional = () => (
    <span>2,000 tokens with an optional label</span>
  );
  const renderRegistryCompact = () => <span>2k</span>;
  const registeredItems = (): MetaRowItem[] => {
    const items: MetaRowItem[] = [
      {
        key: "primary",
        rank: 1,
        required: metaItemRequired(),
        class: "registry-primary",
        render: renderRegistryPrimary,
      },
      {
        key: "optional",
        rank: 3,
        class: "registry-optional",
        compact: renderRegistryCompact,
        render: renderRegistryOptional,
      },
    ];
    const present = metaItemPresent() ? items : items.slice(0, 1);
    return metaItemsReversed() ? present.toReversed() : present;
  };

  return (
    <div class="style-columns">
      <section data-stability="work-strip">
        <button
          type="button"
          data-trigger="work-strip"
          onClick={() => setWorkTick((n) => n + 1)}
        >
          Tick WorkStrip
        </button>
        <WorkStrip
          runs={currentWorkRuns()}
          shown={false}
          action={noopAction}
        />
      </section>

      <section data-stability="message-facts">
        <button
          type="button"
          data-trigger="message-facts"
          onClick={() => setMessageTick((n) => n + 1)}
        >
          Tick Message
        </button>
        <Message
          message={assistantMessage}
          presentation={currentPresentation()}
          prefs={DEFAULT_PREFS}
          permissions={[]}
          queued={false}
          readOnly
          onOpenChild={() => {}}
        />
      </section>

      <section data-stability="sidebar-row" style={{ width: "360px" }}>
        <button
          type="button"
          data-trigger="sidebar-row"
          onClick={() => setSidebarTick((n) => n + 1)}
        >
          Tick SidebarRow
        </button>
        <SidebarRow
          title={{
            text: "Workspace",
            qualifiers: [
              { text: "branch", title: `rev-${sidebarTick()}` },
              { text: "origin", title: "/repo" },
            ],
          }}
        />
      </section>

      <section data-stability="meta-text">
        <button
          type="button"
          data-trigger="meta-text"
          onClick={() => setMetaTextTick((n) => n + 1)}
        >
          Tick MetaText
        </button>
        <span data-meta-text-host>
          <MetaText
            items={[
              `rev ${metaTextTick()}`,
              tokenCount(1200 + metaTextTick() * 100),
              elapsed(4000 + metaTextTick() * 1000),
            ]}
          />
        </span>
      </section>

      <section data-stability="meta-row">
        <button
          type="button"
          data-trigger="meta-row-shrink"
          onClick={() => setMetaRowWidth(140)}
        >
          Shrink MetaRow
        </button>
        <button
          type="button"
          data-trigger="meta-row-grow"
          onClick={() => setMetaRowWidth(360)}
        >
          Grow MetaRow
        </button>
        <div
          data-meta-row-box
          style={{ width: `${metaRowWidth()}px`, overflow: "hidden" }}
        >
          <MetaRow whole>
            <MetaItem rank={1} required>Primary fact</MetaItem>
            <MetaItem rank={2} compact={<span>2k</span>}>
              <span>2,000 tokens</span>
            </MetaItem>
            <MetaItem rank={3}>Optional extra label</MetaItem>
          </MetaRow>
        </div>
      </section>

      <section data-stability="meta-registry">
        <button
          type="button"
          data-trigger="registry-reorder"
          onClick={() => setMetaItemsReversed((old) => !old)}
        >
          Reorder registered items
        </button>
        <button
          type="button"
          data-trigger="registry-required"
          onClick={() => setMetaItemRequired((old) => !old)}
        >
          Toggle required fact
        </button>
        <button
          type="button"
          data-trigger="registry-remove"
          onClick={() => setMetaItemPresent((old) => !old)}
        >
          Toggle optional fact
        </button>
        <div style={{ width: `${metaRowWidth()}px` }}>
          <MetaRow whole items={registeredItems()}>
            <span data-unregistered-fact>Unowned</span>
          </MetaRow>
        </div>
      </section>

      <section data-stability="scroll-region">
        <button
          type="button"
          data-trigger="scroll-same"
          onClick={() => scrollEl?.dispatchEvent(new Event("scroll"))}
        >
          Dispatch same scroll
        </button>
        <span data-scroll-geometry-count>{geomCount()}</span>
        <ScrollRegion
          axis="y"
          ref={(el) => scrollEl = el}
          style={{ height: "80px", width: "200px" }}
          onGeometry={() => setGeomCount((n) => n + 1)}
        >
          <div style={{ height: "300px" }}>Scrollable content</div>
        </ScrollRegion>
      </section>

      <section data-stability="status-light">
        <button
          type="button"
          data-trigger="lamp-recover"
          onClick={() => setLampState("working")}
        >
          Recover lamp
        </button>
        <button
          type="button"
          data-trigger="lamp-verdict"
          onClick={() => setLampState("blocked")}
        >
          Change verdict
        </button>
        <StatusLight state={lampState()} />
      </section>

      <section data-stability="activity-group">
        <button
          type="button"
          data-trigger="activity-group"
          onClick={() => setGroupTick((n) => n + 1)}
        >
          Tick ActivityGroup
        </button>
        <ActivityGroup
          group={currentGroup()}
          prefs={DEFAULT_PREFS}
          body={() => <div>Body</div>}
          status={groupTick() >= 0 ? renderGroupStatus : undefined}
        />
      </section>

      <section data-stability="turn-path">
        <button
          type="button"
          data-trigger="turn-path"
          onClick={() => setTurnTick((n) => n + 1)}
        >
          Tick TurnPath
        </button>
        <span data-turn-path-clicks>{beadClicks()}</span>
        <TurnPathRow
          kind="tool"
          stop={{
            id: "stop-1",
            kind: "tool",
            label: "Read file",
            preview: `Read file rev ${turnTick()}`,
            detail: "Read file detail",
          }}
          open={turnTick() % 2 === 1}
          onBeadClick={() => setBeadClicks((n) => n + 1)}
        >
          <span>Stop body</span>
        </TurnPathRow>
        <TurnPathStepFold
          owner="press-geometry"
          stops={[{
            id: "fold-stop",
            kind: "tool",
            label: "Folded step",
            preview: "Folded step",
          }]}
          connectAbove
          connectBelow
        >
          {() => <span>Folded step body</span>}
        </TurnPathStepFold>
        <TurnPathRow kind="tool" rail>
          <span>Next spine row</span>
        </TurnPathRow>
      </section>
    </div>
  );
}
