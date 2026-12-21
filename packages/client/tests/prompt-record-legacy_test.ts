// SPDX-License-Identifier: LGPL-3.0-only
// Moved from reload-sends_test.ts (D113): an older version's saved sends now
// become prompt records, which resolve themselves by native evidence (see
// prompt-record_test.ts "offline prompt custody ...").
import { assert, assertEquals } from "@std/assert";
import {
  createPromptRecords,
  type LocalPromptRecord,
} from "../prompt-record.ts";
import {
  adoptLegacySend,
  createLegacySendUpgrade,
  legacySendDraft,
  legacySendUnattempted,
} from "../prompt-record-legacy.ts";
import { pendingMessage } from "../pending-send.ts";

const target = { sidecarId: "local", sessionID: "opcv2-ses_test" };
const key = `${target.sidecarId}/${target.sessionID}`;
const missing = "msg_12345678901234567890";
const queued = "msg_12345678901234567891";

function records() {
  return createPromptRecords({ save() {}, publish() {} });
}

Deno.test("legacy saved sends become Sending records; nothing is resent or dropped", () => {
  const prompts = records();
  const upgrade = createLegacySendUpgrade(() => prompts);
  upgrade.sends.restore([{
    target,
    sends: [
      {
        id: "unconfirmed",
        messageID: missing,
        prompt: { parts: [{ kind: "text", text: "Retain this" }] },
      },
      // Never got an ID or any input: nothing to keep.
      { id: "empty" },
      // Never got a native identity: a fresh one; its evidence is absence.
      { id: "queued", prompt: { parts: [{ kind: "text", text: "Held" }] } },
    ],
  }]);
  // Restore only reads; the prompt owner takes them once the reload is ready.
  assertEquals(prompts.snapshot(), []);
  upgrade.adopt();
  const rows = prompts.snapshot() as LocalPromptRecord[];
  assertEquals(
    rows.map((row) => [row.session, row.phase, row.content.input]),
    [[key, "sending", "Retain this"], [key, "sending", "Held"]],
  );
  assertEquals(rows[0].messageID, missing);
  assert(/^msg_/.test(rows[1].messageID) && rows[1].messageID !== missing);
  // Adopted sends leave their old key.
  assertEquals(upgrade.sends.snapshot(), []);
});

Deno.test("the legacy transcript checkpoint keeps its input under its own identity", () => {
  const prompts = records();
  const upgrade = createLegacySendUpgrade(() => prompts);
  const message = pendingMessage(queued, target.sessionID, [{
    kind: "text",
    text: "Original text",
  }]);
  upgrade.transcripts.restore([{ target, sends: [{ message }] }]);
  upgrade.adopt();
  assertEquals(
    (prompts.snapshot() as LocalPromptRecord[]).map((row) => [
      row.messageID,
      row.content.input,
    ]),
    [[queued, "Original text"]],
  );
  assertEquals(upgrade.transcripts.snapshot(), []);
});

Deno.test("an adopted send never replaces a record the prompt owner already has", () => {
  const prompts = records();
  const existing: LocalPromptRecord = {
    messageID: missing,
    session: key,
    phase: "not-sent",
    content: { input: "Newer", chips: [], mode: "normal" },
  };
  prompts.adopt(existing);
  assertEquals(
    adoptLegacySend(prompts, target, {
      id: "x",
      messageID: missing,
      prompt: { parts: [{ kind: "text", text: "Older" }] },
    }),
    false,
  );
  assertEquals(
    (prompts.get(missing) as LocalPromptRecord).content.input,
    "Newer",
  );
  assertEquals(legacySendDraft({ id: "none" }), undefined);
});

Deno.test("a send stays in its old key until the prompt owner could write it", () => {
  let writable = false;
  const prompts = createPromptRecords({
    save() {
      if (!writable) throw new Error("Input storage is unavailable");
    },
    publish() {},
  });
  const upgrade = createLegacySendUpgrade(() => prompts);
  const saved = [{
    target,
    sends: [{
      id: "kept",
      messageID: missing,
      prompt: { parts: [{ kind: "text" as const, text: "Keep me" }] },
    }],
  }];
  upgrade.sends.restore(saved);
  upgrade.adopt();
  assertEquals(prompts.snapshot(), []);
  assertEquals(upgrade.sends.snapshot(), saved);
  writable = true;
  upgrade.adopt();
  assertEquals(prompts.snapshot().map((row) => row.messageID), [missing]);
  assertEquals(upgrade.sends.snapshot(), []);
});

Deno.test("addendum 6: only an older send never attempted is resumed; an attempted or forwarded one is never sent again", () => {
  const prompts = records();
  const upgrade = createLegacySendUpgrade(() => prompts);
  const send = (id: string, text: string, facts: object) => ({
    id,
    messageID: id,
    prompt: { parts: [{ kind: "text" as const, text }] },
    ...facts,
  });
  upgrade.sends.restore([{
    target,
    sends: [
      send("msg_forwardedforwardedfor", "Forwarded, outcome unknown", {
        attempted: true,
        forwarded: true,
      }),
      send("msg_attemptedattemptedatt", "Attempted", { attempted: true }),
      send("msg_queuedqueuedqueuedque", "Queued in the browser", {
        attempted: false,
        forwarded: false,
      }),
      // No record of whether it left the browser: never resent.
      send("msg_unknownunknownunknown", "Unknown", {}),
    ],
  }]);
  upgrade.adopt();
  // Every older send waits for native evidence first: native may have it
  // even when the older version recorded it as never handed on.
  assertEquals(prompts.pending(), []);
  assertEquals(
    (prompts.snapshot() as LocalPromptRecord[]).map((row) => [
      row.messageID,
      !!row.legacy,
      !!row.unattempted,
    ]),
    [
      ["msg_forwardedforwardedfor", true, false],
      ["msg_attemptedattemptedatt", true, false],
      ["msg_queuedqueuedqueuedque", true, true],
      ["msg_unknownunknownunknown", true, false],
    ],
  );
  // Native does not have them: only the never-attempted one is held for the
  // pump; an attempted one is never sent again.
  for (const id of ["msg_forwardedforwardedfor", "msg_attemptedattemptedatt"]) {
    assertEquals(prompts.releaseUnattempted(id), false);
  }
  assertEquals(prompts.releaseUnattempted("msg_queuedqueuedqueuedque"), true);
  assertEquals(prompts.pending().map(({ messageID }) => messageID), [
    "msg_queuedqueuedqueuedque",
  ]);
});

Deno.test("an older send counts as never attempted only when it says so", () => {
  assertEquals(legacySendUnattempted({ id: "a", attempted: false }), true);
  assertEquals(
    legacySendUnattempted({ id: "b", attempted: false, forwarded: true }),
    false,
  );
  assertEquals(legacySendUnattempted({ id: "c", attempted: true }), false);
  assertEquals(legacySendUnattempted({ id: "d" }), false);
});
