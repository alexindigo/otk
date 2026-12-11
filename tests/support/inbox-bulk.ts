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
// Match the wire limits without resolving the Deno package alias in Playwright.
export const FIXTURE_INBOX_PACKET_BYTES = 64 * 1024;
export const FIXTURE_INBOX_FRAGMENT_UNITS = Math.floor(
  (FIXTURE_INBOX_PACKET_BYTES - 128) / 6,
);

/** Transform logical Inbox frames on one socket; forward browser ACKs as-is.
 * Return a new frame for changes and the input for unchanged frames. A change
 * must fit in the final packet without modifying the already-credited prefix. */
export function transformFixtureInbox(
  transform: (frame: InboxBulk) => InboxBulk,
): (packet: ServerFrame) => ServerFrame {
  return rewriteInbox(transform, "suffix");
}

function rewriteInbox(
  transform: (frame: InboxBulk) => InboxBulk,
  mode: "suffix" | "replace",
): (packet: ServerFrame) => ServerFrame {
  const reassemble = reassembleInbox();
  let prefix = "";
  return function rewrite(packet) {
    if (
      packet.t === "inbox.snapshot" || packet.t === "inbox.patch" ||
      packet.t === "inbox.summaries"
    ) return transform(packet);
    if (packet.t !== "inbox.fragment") return packet;

    const logical = reassemble(packet);
    if (!logical) {
      // Earlier credits must reach the browser before the server sends more.
      // Full replacement opts in to an inert prefix of nonempty whitespace.
      if (mode === "replace") return { ...packet, data: " " };
      prefix += packet.data;
      return packet;
    }
    const head = prefix;
    prefix = "";
    const next = transform(logical);
    if (mode === "suffix" && next === logical) return packet;
    const encoded = JSON.stringify(next);
    if (!encoded.startsWith(head)) {
      throw new RangeError("Fixture Inbox rewrite changes a credited prefix");
    }
    const data = encoded.slice(head.length);
    const result = { ...packet, data };
    if (
      !data.length ||
      (mode === "replace"
        ? utf8.encode(data).length > FIXTURE_INBOX_FRAGMENT_BYTES
        : data.length > FIXTURE_INBOX_FRAGMENT_UNITS ||
          utf8.encode(JSON.stringify(result)).length >
            FIXTURE_INBOX_PACKET_BYTES)
    ) {
      throw new RangeError(
        "Fixture Inbox rewrite exceeds the final fragment budget",
      );
    }
    return result;
  };
}

/** Isolate an Inbox fixture while keeping real credits with the browser. */
export function rewriteFixtureInbox(
  inbox: InboxSnapshot,
): (packet: ServerFrame) => ServerFrame | undefined {
  if (
    inbox.projects.some((row) => row.directory === absentDirectory) ||
    Object.hasOwn(inbox.summaries ?? {}, absentDirectory)
  ) throw new TypeError("Fixture Inbox contains its absent-directory sentinel");
  const rewrite = rewriteInbox(
    (frame) => maskInboxBulk(frame, inbox),
    "replace",
  );
  return (packet) => {
    if (packet.t === "inbox.patch" || packet.t === "inbox.summaries") return;
    return rewrite(packet);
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
