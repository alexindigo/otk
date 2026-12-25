// SPDX-License-Identifier: LGPL-3.0-only
import { createMemo } from "solid-js";
import {
  collectionState,
  errorFeedback,
  sessionActivity,
  type TimelinePrompt,
  timelinePrompts,
} from "@otk/client";
import { entityKey, isRealPrompt } from "@otk/protocol";
import { useShellPorts } from "../shell/context.tsx";
import { useUiRegistries } from "../registries/context.tsx";
import type { PanelDefinition, SurfaceRegistry } from "../registries/shell.ts";
import Timeline from "../components/Timeline.tsx";
import { TimelineIcon } from "../components/ChromeIcons.tsx";
import { messageFrames } from "../components/message-layout.ts";

export function registerTimelinePanel(
  registry: SurfaceRegistry<PanelDefinition>,
): void {
  registry.register({
    id: "timeline",
    title: "Timeline",
    description: "Timeline - show prompts in order.",
    icon: TimelineIcon,
    component: () => {
      const shell = useShellPorts();
      const { parts } = useUiRegistries();
      const prompts = createMemo((): TimelinePrompt[] => {
        const target = shell.selection();
        const records = shell.transcript.records?.();
        const keep = (prompt: TimelinePrompt) =>
          messageFrames(
            { ...prompt, role: "user" },
            (part) => parts.presentation(part, shell.toggles.state.prefs),
          ).prompt;
        if (records) {
          void records.state.revision;
          const { messageIDs, messagesByID, queuedIDs } = records.state;
          const rows: TimelinePrompt[] = [];
          for (const id of messageIDs) {
            const message = messagesByID[id];
            if (!message || !isRealPrompt(message)) continue;
            const entry = records.projection.entry(id);
            const pendingQueued = !!entry?.send &&
              entry.send.phase === "pending" &&
              !records.projection.committed(id);
            const prompt: TimelinePrompt = {
              id: message.id,
              time: message.time.created,
              queued: queuedIDs.has(id) || pendingQueued,
              parts: message.parts,
            };
            if (keep(prompt)) rows.push(prompt);
          }
          return rows;
        }
        return timelinePrompts(
          shell.transcript.messages(),
          !!target &&
            sessionActivity(
              shell.inbox(target.sidecarId).entities,
              entityKey("session", target.sessionID),
            ).queuesPrompts,
        ).filter(keep);
      });
      const error = () => {
        const records = shell.transcript.records?.();
        const failure = records?.state.error ?? records?.state.pageError;
        return failure ? errorFeedback(failure) : undefined;
      };
      return (
        <Timeline
          session={shell.selection()}
          prompts={prompts()}
          state={collectionState(
            shell.transcript.answered?.() === true,
            prompts().length,
          )}
          error={error()}
          exhausted={shell.transcript.exhausted()}
          paging={shell.transcript.paging()}
          preview={(prompt) =>
            prompt.parts.map((part) =>
              parts.presentation(part, shell.toggles.state.prefs).text
            ).filter(Boolean).join("\n\n")}
          directory={shell.entries().find((entry) =>
            entry.sidecarId === shell.selection()?.sidecarId &&
            entry.id === shell.selection()?.sessionID
          )?.directory}
          onOlder={() => shell.transcript.older()}
          onReveal={shell.transcript.reveal}
        />
      );
    },
  });
}
