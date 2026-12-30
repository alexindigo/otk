// SPDX-License-Identifier: LGPL-3.0-only
import { renderToString } from "@solidjs/web";
import { type Element, For } from "solid-js";
import { DEFAULT_PREFS, type Message as MessageData } from "@otk/protocol";
import {
  createDisclosures,
  createTranscriptProjection,
  partitionProgressiveTurnSteps,
  projectIntervalStops,
  projectReplyTurnPath,
} from "@otk/client";
import Message from "../../components/Message.tsx";
import TurnPathFold from "../../components/TurnPathFold.tsx";
import { TurnPathInterval } from "../../components/TurnPath.tsx";
import { DisclosuresProvider } from "../../components/Disclosure.tsx";
import { workRuns } from "../../components/work-log.ts";
import { registerTextPart } from "../../components/parts/TextPart.tsx";
import { registerUnknownPart } from "../../components/parts/UnknownPart.tsx";
import { unknownPartPresentation } from "../../components/parts/unknown-part.ts";
import { createUiRegistries, UiProvider } from "../../registries/context.tsx";

/** Render the real transcript row/fold components without a browser or DOM shim. */
export async function renderLeadingWorkProof(
  messages: MessageData[],
  foldsOpen: boolean,
  detailsOpen = false,
): Promise<string> {
  const projection = createTranscriptProjection();
  projection.reset(
    messages.map((message, sourceOrder) => ({ ...message, sourceOrder })),
  );
  const state = projection.state;
  const collapse = state.turnPathCollapse;
  const registries = createUiRegistries();
  registerTextPart(registries.parts);
  registerUnknownPart(registries.parts);
  const disclosures = createDisclosures({});
  const runs = new Map(
    Object.values(state.repliesByID).map((reply) => [
      reply.key,
      workRuns({
        parts: reply.message.parts,
        segments: reply.segments,
        terminal: collapse.settledReplies.has(reply.key),
        now: 6000,
        presentation: (part) =>
          part.kind === "tool"
            ? {
              work: { start: part.call.time.start, end: part.call.time.end },
              run: {
                label: part.call.tool === "bash" ? part.call.command : "Action",
              },
            }
            : unknownPartPresentation(part),
      }),
    ]),
  );
  for (const fold of collapse.folds.values()) {
    await disclosures.bind("turnPathFold", {
      scope: "standalone",
      id: fold.key,
    }).set(foldsOpen);
  }
  for (const reply of Object.values(state.repliesByID)) {
    const path = projectReplyTurnPath({
      ownerID: reply.key,
      segments: reply.segments,
      runs: runs.get(reply.key)?.runs,
    });
    for (const position of ["before", "after"] as const) {
      const stops = [
        ...(position === "before"
          ? collapse.leadingWork.get(reply.key)?.stops ?? []
          : []),
        ...path[position],
      ];
      for (
        const segment of partitionProgressiveTurnSteps(
          stops,
          collapse.settledReplies.has(reply.key),
          `${reply.key}:${position}`,
        ).segments
      ) {
        if (segment.kind === "fold") {
          await disclosures.bind("turnPathTurn", {
            scope: "standalone",
            id: segment.key,
          }).set(foldsOpen);
        }
      }
      for (const stop of stops) {
        await disclosures.bind("turnPathStop", {
          scope: "standalone",
          id: stop.id,
        }).set(detailsOpen);
      }
    }
  }
  function renderRow(key: string, inSilentFold = false): Element {
    const fold = collapse.folds.get(key);
    if (fold) {
      return (
        <TurnPathFold
          fold={fold}
          messageIDs={[]}
          connectAbove={false}
          connectBelow={false}
          showCost={false}
          renderRow={(key) => renderRow(key, true)}
        />
      );
    }
    const group = state.records.groups[key];
    if (group) {
      return (
        <TurnPathInterval
          stops={projectIntervalStops(group, state.repliesByID)}
          identity={{}}
          prefs={DEFAULT_PREFS}
        />
      );
    }
    const reply = state.repliesByID[key];
    const leading = collapse.leadingWork.get(key);
    return (
      <Message
        ownerID={key}
        message={reply.message}
        segments={reply.segments}
        settledSteps={collapse.settledReplies.has(key)}
        inSilentFold={inSilentFold}
        leadingStops={leading?.stops}
        renderLeadingRows={leading
          ? () => leading.rowKeys.map((key) => renderRow(key, true))
          : undefined}
        prefs={DEFAULT_PREFS}
        permissions={[]}
        onOpenChild={() => {}}
        queued={false}
        work={{
          runs: runs.get(key)!,
          shown: false,
          action: () => ({
            availability: () => ({ available: true }),
            subscribe: () => () => {},
            run: () => Promise.resolve({ kind: "shown" }),
          }),
          onFeedback: () => {},
        }}
      />
    );
  }
  return renderToString(() => (
    <UiProvider registries={registries}>
      <DisclosuresProvider owner={disclosures}>
        <For each={collapse.keys}>{(key) => renderRow(key)}</For>
      </DisclosuresProvider>
    </UiProvider>
  ), { noScripts: true });
}
