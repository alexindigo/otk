// SPDX-License-Identifier: LGPL-3.0-only
import type {
  InboxBulk,
  InboxOp,
  InboxSnapshot,
  ServerFrame,
} from "@otk/protocol";

export type InboxFragment = Extract<ServerFrame, { t: "inbox.fragment" }>;

/** One logical Inbox cursor per socket, independent of delivery or ACKs. */
export function reassembleInbox(): (
  packet: InboxFragment,
) => InboxBulk | undefined {
  const parts: string[] = [];
  return function append(packet) {
    parts.push(packet.data);
    if (!packet.last) return;
    const data = parts.join("");
    parts.length = 0;
    return JSON.parse(data) as InboxBulk;
  };
}

const absentDirectory = "/@otk-test/absent";
const utf8 = new TextEncoder();
// A fixture can grow a short real fragment. This test-only payload budget
// bounds UTF-16 units as well, without a protocol runtime import in Playwright.
// The Deno rewrite unit checks it against the receiver's protocol limit.
export const FIXTURE_INBOX_FRAGMENT_BYTES = 8 * 1024;

/** Isolate an Inbox fixture while keeping real credits with the browser. */
export function rewriteFixtureInbox(
  inbox: InboxSnapshot,
): (packet: ServerFrame) => ServerFrame | undefined {
  if (
    inbox.projects.some((row) => row.directory === absentDirectory) ||
    Object.hasOwn(inbox.summaries ?? {}, absentDirectory)
  ) throw new TypeError("Fixture Inbox contains its absent-directory sentinel");
  const reassemble = reassembleInbox();
  return function rewrite(packet) {
    if (packet.t === "inbox.snapshot") return maskInboxBulk(packet, inbox);
    if (packet.t === "inbox.patch" || packet.t === "inbox.summaries") return;
    if (packet.t !== "inbox.fragment") return packet;

    const logical = reassemble(packet);
    // Earlier credits must reach the browser before the server sends more.
    // Nonempty JSON whitespace is inert when joined with the final JSON.
    if (!logical) return { ...packet, data: " " };
    const data = JSON.stringify(maskInboxBulk(logical, inbox));
    // Earlier credits have already been consumed; the replacement must fit
    // in the original final packet without minting another credit.
    if (utf8.encode(data).length > FIXTURE_INBOX_FRAGMENT_BYTES) {
      throw new RangeError(
        "Fixture Inbox rewrite exceeds the final fragment budget",
      );
    }
    return { ...packet, data };
  };
}

function maskInboxBulk(frame: InboxBulk, inbox: InboxSnapshot): InboxBulk {
  if (frame.t === "inbox.snapshot") return { ...frame, inbox };
  // The replica requires one revision step per change. Repeated deletions of
  // a missing directory advance the cursor without altering synthetic facts.
  if (frame.t === "inbox.patch") {
    return {
      ...frame,
      ops: Array<InboxOp>(frame.ops.length).fill({
        op: "project.remove",
        directory: absentDirectory,
      }),
    };
  }
  return {
    ...frame,
    summaries: [],
    remove: Array<string>(frame.summaries.length + (frame.remove?.length ?? 0))
      .fill(absentDirectory),
  };
}
