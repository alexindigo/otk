// SPDX-License-Identifier: LGPL-3.0-only
import { booleanPreference, type PreferenceRegistry } from "../prefs.ts";
export interface TranscriptPreferences {
  timestamps: boolean;
  thinking: "show" | "hide";
  toolDetails: boolean;
  conceal: boolean;
  genericToolOutput: boolean;
  scrollbar: boolean;
  showCost: boolean;
  collapseFileChanges: boolean;
  expandWork: boolean;
  expandToolOutput: boolean;
  expandSystem: boolean;
  expandDelegation: boolean;
  expandOutgoing: boolean;
  expandRecords: boolean;
  expandSource: boolean;
  expandCompaction: boolean;
  expandStepMarkers: boolean;
  expandSnapshots: boolean;
}
export function registerTranscriptPreferences(
  registry: PreferenceRegistry,
): void {
  registry.register({
    key: "collapseFileChanges",
    default: true,
    validate: booleanPreference,
    label: "Expand file changes by default",
    description: "Open file-change details automatically in the transcript.",
    display: {
      order: 5,
      control: { kind: "toggle", onValue: false, offValue: true },
    },
    settings: {
      group: "transcript",
      order: 3,
      control: { kind: "toggle", onValue: false, offValue: true },
    },
  });
  registry.register({
    key: "showCost",
    default: true,
    validate: booleanPreference,
    label: "Show cost",
    description: "Include cost in the conversation's usage summaries.",
    display: { order: 7, control: { kind: "toggle" } },
  });
  registry.register({
    key: "timestamps",
    // Retain stored/API compatibility; D21 makes message clocks unconditional.
    default: false,
    validate: booleanPreference,
    label: "Always show timestamps",
  });
  registry.register({
    key: "toolDetails",
    default: true,
    validate: booleanPreference,
    label: "Show successful tool rows",
    description: "Include successful tool calls in the transcript.",
    display: { order: 2, control: { kind: "toggle" } },
    settings: {
      group: "transcript-visibility",
      order: 1,
      control: { kind: "toggle" },
    },
  });
  registry.register({
    key: "conceal",
    default: true,
    validate: booleanPreference,
    label: "Conceal markup",
    description: "Hide markup delimiters in rendered conversation text.",
    display: { order: 3, control: { kind: "toggle" } },
  });
  registry.register({
    key: "genericToolOutput",
    default: true,
    validate: booleanPreference,
    label: "Show results for unrecognized tools",
    description: "Include raw results for tools without a dedicated display.",
    display: { order: 4, control: { kind: "toggle" } },
    settings: {
      group: "transcript-visibility",
      order: 2,
      control: { kind: "toggle" },
    },
  });
  registry.register({
    key: "scrollbar",
    default: true,
    validate: booleanPreference,
    label: "Scrollbar",
    description: "Show the transcript scrollbar.",
    display: { order: 6, control: { kind: "toggle" } },
  });
  registry.register({
    key: "thinking",
    default: "hide",
    validate: (value): value is "show" | "hide" =>
      value === "show" || value === "hide",
    label: "Expand thinking by default",
    description: "Open recorded reasoning automatically in the transcript.",
    settings: {
      group: "transcript",
      order: 4,
      control: { kind: "toggle", onValue: "show", offValue: "hide" },
    },
    display: {
      order: 8,
      control: { kind: "toggle", onValue: "show", offValue: "hide" },
    },
  });
  // Retained for stored/API compatibility; D74 removed the transcript Work log.
  registry.register({
    key: "expandWork",
    default: false,
    validate: booleanPreference,
    label: "Expand work logs by default",
  });
  for (
    const [key, label, order, subject] of [
      ["expandToolOutput", "Expand tool output by default", 2, "tool output"],
      ["expandSystem", "Expand System rows by default", 5, "system rows"],
      [
        "expandDelegation",
        "Expand subagent results by default",
        6,
        "subagent results",
      ],
      [
        "expandOutgoing",
        "Expand outgoing messages by default",
        7,
        "outgoing messages",
      ],
      [
        "expandRecords",
        "Expand other native records by default",
        8,
        "other native records",
      ],
      [
        "expandSource",
        "Expand native source by default",
        9,
        "original agent data",
      ],
      [
        "expandCompaction",
        "Always keep session compaction expanded",
        10,
        "session compaction details",
      ],
      [
        "expandStepMarkers",
        "Expand step markers by default",
        11,
        "step markers",
      ],
      ["expandSnapshots", "Expand snapshots by default", 12, "snapshots"],
    ] as const
  ) {
    registry.register({
      key,
      default: false,
      validate: booleanPreference,
      label,
      description: `Open ${subject} automatically in the transcript.`,
      settings: { group: "transcript", order, control: { kind: "toggle" } },
    });
  }
}
