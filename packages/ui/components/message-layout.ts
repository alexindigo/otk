// SPDX-License-Identifier: LGPL-3.0-only
import type { Message, Part, RunStatus } from "@otk/protocol";
import type { TranscriptReply } from "@otk/client";
import { isRunAttemptRecord, isRunFailureRecord } from "@otk/client";
import type { PartPresentation } from "../registries/renderers.ts";

interface PartGroup {
  id: string;
  parts: Part[];
}

export interface PartFrame {
  id: string;
  parts: Part[];
  transcript: boolean;
}
type FramedMessage = Pick<Message, "id" | "role" | "parts"> & {
  origin?: Extract<Message, { role: "user" }>["origin"];
};
/** Provider context is visible content, never a user prompt or prompt action. */
export function messageLayoutRole(
  message: Pick<FramedMessage, "role" | "origin">,
): "user" | "assistant" | "context" {
  return message.role === "assistant"
    ? "assistant"
    : message.role === "user" && message.origin === undefined
    ? "user"
    : "context";
}

export function messagePartPresentation(
  part: Part,
  value: PartPresentation,
  status: RunStatus | undefined,
): PartPresentation {
  return isRunFailureRecord(status, part) ? { ...value, hidden: true } : value;
}

/** Frame membership without allocating a frame or evaluating copy source. */
export function renderablePartPresentation(
  part: Part,
  presentation: (part: Part) => PartPresentation,
  workProjectedSeparately = false,
): PartPresentation | undefined {
  if (isRunAttemptRecord(part)) return;
  const value = presentation(part);
  if (!value.hidden && !(workProjectedSeparately && value.work)) return value;
}
/** Feature-owned framing is separate from work grouping; mixed messages keep
 * ordinary adjacent content together without enclosing transcript markers. */
export function partFrames(
  parts: Part[],
  presentation: (part: Part) => PartPresentation,
  workProjectedSeparately = false,
): PartFrame[] {
  const frames: PartFrame[] = [];
  for (const part of parts) {
    const value = renderablePartPresentation(
      part,
      presentation,
      workProjectedSeparately,
    );
    if (!value) continue;
    const transcript = value.frame === "transcript",
      previous = frames.at(-1);
    if (!transcript && previous && !previous.transcript) {
      previous.parts.push(part);
    } else frames.push({ id: part.id, parts: [part], transcript });
  }
  return frames;
}
/** One presentation contract for transcript frames and prompt navigation. */
export function messageFrames(
  message: FramedMessage,
  presentation: (part: Part) => PartPresentation,
): {
  frames: PartFrame[];
  userBubble: boolean;
  prompt: boolean;
  copyable: boolean;
} {
  let copyable = false;
  const frames = partFrames(message.parts, (part) => {
    const value = presentation(part);
    copyable ||= value.copyable ?? !!value.text;
    return value;
  }, message.role === "assistant");
  const role = messageLayoutRole(message);
  const userBubble = role === "user" &&
    frames.some((frame) => !frame.transcript);
  return {
    copyable,
    userBubble,
    frames: frames.length || message.role === "user" ? frames : [{
      id: message.id,
      parts: [],
      transcript: false,
    }],
    prompt: role === "user" && userBubble,
  };
}

export interface MessageLayout {
  frames: { id: string; transcript: boolean; groups: PartGroup[] }[];
  userBubble: boolean;
  prompt: boolean;
  copyable: boolean;
}
interface Descriptor {
  part: Part;
  messageID: string;
  value: PartPresentation;
  copyable: boolean;
}
/** Presentation indexes borrow source segments; ordinary replacements never
 * flatten a grouped reply or re-run historical feature presenters. */
/** The same message whose parts were replaced wholesale (a pending prompt
 * confirmed by native, whose parts carry native IDs) keeps each frame at its
 * position and kind, so its DOM, focus and open menus survive. Otherwise a
 * frame takes its first part's identity. */
export function frameAtPosition(
  previous: readonly { id: string; transcript: boolean }[],
  position: number,
  frame: Pick<PartFrame, "id" | "transcript">,
  replaced: boolean,
  used: ReadonlySet<string>,
): string {
  const at = previous[position];
  return replaced && at && at.transcript === frame.transcript &&
      !used.has(at.id)
    ? at.id
    : frame.id;
}

/** The group counterpart of frameAtPosition: in a wholesale replacement a
 * group keeps the identity at its position, so its DOM (and anything anchored
 * to it, such as an open context menu) survives. */
export function groupAtPosition(
  previous: readonly { id: string }[] | undefined,
  position: number,
  id: string,
  replaced: boolean,
  used: ReadonlySet<string>,
): string {
  const at = previous?.[position];
  return replaced && at && !used.has(at.id) ? at.id : id;
}

/** True when a prose part group has a following group inside the same frame,
 * safe under ContentWindow virtualization without sibling CSS selectors. */
export function partGroupHasNext(
  groups: readonly { id: string }[],
  id: string,
): boolean {
  return groups.length > 1 && groups.at(-1)?.id !== id;
}

export function createMessageLayout() {
  let state: MessageLayout = {
    frames: [],
    userBubble: false,
    prompt: false,
    copyable: false,
  };
  let preference: string | undefined, previousRole = "", copyable = 0;
  let previousInlineWork = false;
  let order: string[] = [];
  const segments = new Map<
    string,
    {
      parts: Part[];
      rows: Descriptor[];
    }
  >();
  const parts = new Map<string, Descriptor>();
  const slots = new Map<
    string,
    { frame: number; group: number; index: number }
  >();
  return {
    source: (id: string) => parts.get(id)?.messageID,
    failure: (id: string) => parts.get(id)?.value.failure,
    update(
      id: string,
      role: string,
      input: readonly TranscriptReply["segments"][number][],
      version: string,
      present: (part: Part) => PartPresentation,
      inlineWork = false,
    ): MessageLayout {
      const changedPreferences = preference !== version;
      const sameMessages = order.length === input.length &&
        input.every((segment, i) => segment.messageID === order[i]);
      let structural = role !== previousRole ||
        inlineWork !== previousInlineWork ||
        order.length !== input.length ||
        input.some((segment, i) => segment.messageID !== order[i]);
      const replacements: { before: Descriptor; after: Descriptor }[] = [];
      for (const segment of input) {
        const old = segments.get(segment.messageID);
        if (!changedPreferences && old?.parts === segment.parts) continue;
        const rows = segment.parts.map((part) => {
          const before = parts.get(part.id);
          if (
            !changedPreferences && before?.part === part &&
            before.messageID === segment.messageID
          ) return before;
          const value = present(part);
          const after = {
            part,
            messageID: segment.messageID,
            value,
            copyable: value.copyable ?? !!value.text,
          };
          if (
            !before || !!before.value.hidden !== !!value.hidden ||
            before.value.frame !== value.frame ||
            !!before.value.work !== !!value.work
          ) structural = true;
          if (before) replacements.push({ before, after });
          parts.set(part.id, after);
          return after;
        });
        if (
          !old || old.rows.length !== rows.length ||
          rows.some((row, i) => row.part.id !== old.rows[i].part.id)
        ) structural = true;
        segments.set(segment.messageID, {
          parts: segment.parts,
          rows,
        });
      }
      preference = version;
      previousRole = role;
      previousInlineWork = inlineWork;
      if (structural) {
        const rows = input.flatMap((segment) =>
          segments.get(segment.messageID)!.rows
        );
        const retained = new Set(rows.map((row) => row.part.id));
        for (const key of parts.keys()) {
          if (!retained.has(key)) parts.delete(key);
        }
        const members = new Set(input.map((segment) => segment.messageID));
        for (const key of segments.keys()) {
          if (!members.has(key)) segments.delete(key);
        }
        copyable = rows.reduce((count, row) => count + Number(row.copyable), 0);
        const frames = partFrames(
          rows.map((row) => row.part),
          (part) => parts.get(part.id)!.value,
          role === "assistant" && !inlineWork,
        );
        if (!frames.length && role === "assistant") {
          frames.push({ id, parts: [], transcript: false });
        }
        const usedGroups = new Set<string>(), usedFrames = new Set<string>();
        // Wholesale replacement: no part of the new layout was known.
        const replaced = sameMessages &&
          !frames.some((frame) =>
            frame.parts.some((part) => slots.has(part.id))
          );
        const next = frames.map((frame, f) => {
          const groups = frame.parts.map((part): PartGroup => ({
            id: part.id,
            parts: [part],
          }));
          // Prepending source keeps already-measured prose identities.
          for (const [g, group] of groups.entries()) {
            const known = group.parts.map((part) => slots.get(part.id)).find((
              slot,
            ) =>
              slot &&
              !usedGroups.has(state.frames[slot.frame].groups[slot.group].id)
            );
            if (known) {
              const previous = state.frames[known.frame].groups[known.group];
              group.id = previous.id;
            } else {
              group.id = groupAtPosition(
                state.frames[f]?.groups,
                g,
                group.id,
                replaced,
                usedGroups,
              );
            }
            if (usedGroups.has(group.id)) group.id = `group:${group.id}`;
            usedGroups.add(group.id);
          }
          const known = groups.flatMap((group) => group.parts).map((part) =>
            slots.get(part.id)
          ).find((slot) =>
            slot && !usedFrames.has(state.frames[slot.frame].id)
          );
          let key = known
            ? state.frames[known.frame].id
            : frameAtPosition(state.frames, f, frame, replaced, usedFrames);
          if (usedFrames.has(key)) key = `frame:${key}`;
          usedFrames.add(key);
          return { id: key, transcript: frame.transcript, groups };
        });
        slots.clear();
        next.forEach((frame, f) =>
          frame.groups.forEach((group, g) => {
            group.parts.forEach((part, index) =>
              slots.set(part.id, { frame: f, group: g, index })
            );
          })
        );
        order = input.map((segment) => segment.messageID);
        const userBubble = role === "user" &&
          next.some((frame) => !frame.transcript);
        state = {
          frames: next,
          userBubble,
          prompt: role === "user" && userBubble,
          copyable: copyable > 0,
        };
        return state;
      }
      let frames = state.frames;
      const changedFrames = new Set<number>(),
        changedGroups = new Set<string>();
      const writable = (f: number, g: number) => {
        if (frames === state.frames) frames = [...frames];
        if (!changedFrames.has(f)) {
          frames[f] = { ...frames[f], groups: [...frames[f].groups] };
          changedFrames.add(f);
        }
        const key = `${f}:${g}`;
        if (!changedGroups.has(key)) {
          const group = frames[f].groups[g];
          frames[f].groups[g] = { ...group, parts: [...group.parts] };
          changedGroups.add(key);
        }
        return frames[f].groups[g];
      };
      for (const { before, after } of replacements) {
        copyable += Number(after.copyable) - Number(before.copyable);
        const slot = slots.get(after.part.id);
        if (!slot || before.part === after.part) continue;
        writable(slot.frame, slot.group).parts[slot.index] = after.part;
      }
      if (
        frames !== state.frames ||
        state.copyable !== (copyable > 0)
      ) {
        state = { ...state, frames, copyable: copyable > 0 };
      }
      return state;
    },
  };
}
