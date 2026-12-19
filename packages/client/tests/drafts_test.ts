// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import {
  choiceUnchanged,
  consumeSentDraftSelection,
  createDrafts,
  emptyDraft,
  recalledPromptDraft,
  stampChoices,
} from "../drafts.ts";
import { createState } from "../state.ts";
import { serialize } from "../draft-content.ts";
import { prepareAttachments } from "../attachment-batches.ts";
import type { Draft } from "../drafts.ts";
import type { LocalPromptRecord } from "../prompt-record.ts";

Deno.test("promotion gives an existing empty live draft the source choices after Send", () => {
  for (const variant of ["high", undefined]) {
    const drafts = createDrafts(createState, {
      scope: "promotion-selection",
      unavailable() {},
      savePrompts() {},
    });
    const selection = {
      agent: "review",
      model: { provider: "selected", model: "astra" },
      variant,
      slot: "chosen-slot",
    };
    drafts.writer("live")(emptyDraft());
    drafts.writer("new")({
      ...emptyDraft(),
      ...selection,
      input: "First prompt",
    });
    const source = drafts.prompts!.draft("new");
    assert(source);
    assertEquals(drafts.rehome!("new", "live"), true);
    assertEquals(drafts.prompts!.draft("live")?.messageID, source.messageID);
    assertEquals(drafts.prompts!.send(source.messageID), true);
    assertEquals(drafts.current("live"), { ...emptyDraft(), ...selection });
    assert(Object.hasOwn(drafts.current("live"), "variant"));
    assertEquals(drafts.current("new"), emptyDraft());
  }
});

Deno.test("promotion preserves an already explicit destination selection", () => {
  const drafts = createDrafts();
  const model = { provider: "selected", model: "astra" };
  drafts.writer("live")({ ...emptyDraft(), model, variant: undefined });
  drafts.writer("new")({
    ...emptyDraft(),
    input: "First prompt",
    model: { provider: "default", model: "mistral" },
    variant: "high",
  });
  assertEquals(drafts.rehome!("new", "live"), true);
  assertEquals(drafts.current("live"), {
    ...emptyDraft(),
    input: "First prompt",
    model,
    variant: undefined,
  });
});

Deno.test("Edit and Recall keep model and effort together, including explicit Default", () => {
  const model = { provider: "selected", model: "astra" };
  const parts = [{ kind: "text" as const, text: "Try that again" }];
  for (const variant of ["high", undefined]) {
    const draft = recalledPromptDraft([{ model, variant, parts }], new Set());
    assertEquals(draft.model, model);
    assertEquals(draft.variant, variant);
    assert(Object.hasOwn(draft, "variant"));
  }
  const legacy = recalledPromptDraft([{ variant: "high", parts }], new Set());
  assertEquals(legacy.model, undefined);
  assert(!Object.hasOwn(legacy, "variant"));
  assertEquals(legacy.input, "Try that again");
});

Deno.test("Recall restores only edited selection fields, including explicit Default", () => {
  const model = { provider: "selected", model: "astra" };
  const prompt = {
    agent: "review",
    model,
    variant: "high",
    parts: [{ kind: "text" as const, text: "Try that again" }],
  };
  const content = { ...emptyDraft(), input: "Try that again" };
  const unedited = { ...prompt, selectionEdits: [] };
  assertEquals(recalledPromptDraft([unedited], new Set()), content);
  const modelOnly = { ...prompt, selectionEdits: ["model"] as const };
  assertEquals(recalledPromptDraft([modelOnly], new Set()), {
    ...content,
    model,
  });
  const explicitDefault = {
    ...prompt,
    variant: undefined,
    selectionEdits: ["agent", "variant"] as const,
  };
  const recalled = recalledPromptDraft([explicitDefault], new Set());
  assertEquals(recalled, { ...content, agent: "review", variant: undefined });
  assert(Object.hasOwn(recalled, "variant"));
});

Deno.test("a command refusal can restore its input using the empty draft identity it installed", () => {
  const drafts = createDrafts(createState, {
    scope: "empty-command-draft",
    unavailable() {},
    savePrompts() {},
  });
  const write = drafts.writer("session");
  const original = write({ ...emptyDraft(), input: "/export" });
  const prepared = write(emptyDraft());
  assertStrictEquals(drafts.current("session"), prepared);
  write((current) => current === prepared ? original : current);
  assertStrictEquals(drafts.current("session"), original);
});

// Send custody moved to prompt records (D117). An older checkpoint's custody
// is upgraded once; the prompt owner then resolves it by native evidence.
Deno.test("an older checkpoint's send custody becomes Sending prompt records; its kept copies stay recoveries", () => {
  const key = "server/session";
  const original: Draft = {
    input: "  keep exact\nraw text ",
    mode: "shell",
    agent: "build",
    variant: undefined,
    editor: { text: "unsaved editor bytes" },
    chips: [{
      id: "attachment",
      label: "file",
      part: { kind: "text", text: "attached bytes" },
    }],
  };
  const text = (input: string) => ({ ...emptyDraft(), input });
  const legacy = {
    drafts: [[key, text("Open draft")]],
    sends: [{
      key,
      revision: 3,
      items: [
        ["msg_waitingwaitingwaiting", { draft: original, waiting: true }],
        ["msg_uncertainuncertainunc", {
          draft: text("Unconfirmed"),
          waiting: false,
          offer: { kind: "uncertain" },
        }],
        ["msg_withdrawnwithdrawnwit", {
          draft: text("Withdrawn"),
          waiting: false,
          offer: { kind: "recoverable", cause: "withdrawn" },
        }],
        ["recall:msg_recalledrecalledrec", {
          draft: text("Recall copy"),
          waiting: false,
          offer: { kind: "recoverable" },
        }],
        ["deleted:1", {
          draft: text("Deleted session draft"),
          waiting: false,
          offer: { kind: "recoverable", cause: "deleted-close" },
        }],
        // Custody with nothing to keep: no record, no recovery.
        ["msg_emptyemptyemptyemptye", { waiting: true }],
      ],
    }],
    reverts: (createDrafts().snapshot() as { reverts: unknown }).reverts,
  };
  const drafts = createDrafts(createState, {
    scope: "legacy-checkpoint",
    unavailable() {},
    savePrompts() {},
  });
  // As the reload codec decodes it: explicit Default (`variant: undefined`)
  // survives.
  drafts.restore(structuredClone(legacy));
  // Restore only reads; until adoption the old custody stays in its key.
  assertEquals(
    drafts.prompts!.snapshot().filter((row) => row.phase !== "draft"),
    [],
  );
  assertEquals(JSON.stringify(drafts.snapshot()).includes("waiting"), true);
  drafts.adoptLegacySends();
  const rows = (drafts.prompts!.snapshot() as LocalPromptRecord[]).filter((
    row,
  ) => row.phase !== "draft");
  assertEquals(
    rows.map(({ messageID, session, phase }) => [messageID, session, phase]),
    [
      ["msg_waitingwaitingwaiting", key, "sending"],
      ["msg_uncertainuncertainunc", key, "sending"],
      ["msg_withdrawnwithdrawnwit", key, "sending"],
    ],
  );
  // The exact draft, including its mode, editor bytes and explicit Default.
  assertEquals(rows[0].content, original);
  assertEquals(Object.hasOwn(rows[0].content, "variant"), true);
  assertEquals(drafts.current(key).input, "Open draft");
  assertEquals(
    drafts.recoveries(key).map(({ kind, cause, draft }) => [
      kind,
      cause,
      draft.input,
    ]),
    [
      ["recoverable", undefined, "Recall copy"],
      ["recoverable", "deleted-close", "Deleted session draft"],
    ],
  );
  // Nothing of the old custody is written back.
  assertEquals(
    JSON.stringify(drafts.snapshot()).includes("waiting"),
    false,
  );
});

Deno.test("discarding a kept copy never replaces newer draft input", () => {
  const drafts = createDrafts(), key = "local/opcv2-ses_test";
  drafts.parkDeleted(key, ["Stored copy"]);
  drafts.writer(key)((draft) => ({ ...draft, input: "Newer" }));
  const [stored] = drafts.recoveries(key);
  stored.discard();
  assertEquals(drafts.current(key).input, "Newer");
  assertEquals(drafts.recoveries(key), []);
});

Deno.test("parked deleted text restores without a send and Recover exchanges the entire current draft", () => {
  const drafts = createDrafts(), key = "deleted";
  drafts.parkDeleted(key);
  assertEquals(drafts.recoveries(key), []);
  drafts.parkDeleted(key, ["multiline\ntext\n", "other request"]);
  const restored = createDrafts();
  restored.restore(JSON.parse(JSON.stringify(drafts.snapshot())));
  const current = {
    ...emptyDraft(),
    input: "Keep this input too",
    editor: { text: "  exact editor contents\n" },
  };
  restored.writer(key)(current);
  const [first, second] = restored.recoveries(key);
  assertEquals(first.cause, "deleted-close");
  first.run();
  first.run();
  first.discard();
  assertEquals(restored.current(key).input, "multiline\ntext\n");
  const [exchanged] = restored.recoveries(key);
  assertEquals(exchanged.draft, current);
  second.discard();
  assertEquals(restored.recoveries(key), [exchanged]);
  exchanged.run();
  assertEquals(restored.current(key), current);
});

Deno.test("deleted Close fences stale writers while retaining late attachment completion", () => {
  const drafts = createDrafts(), key = "deleted";
  const write = drafts.writer(key);
  const pending = write({
    ...emptyDraft(),
    input: "Unsent",
    chips: [{
      id: "reading",
      label: "Attachment",
      part: { kind: "text", text: "" },
      pending: true,
    }],
  });
  drafts.parkDeleted(key);
  write({ ...emptyDraft(), input: "Stale unmount" });
  const [parked] = drafts.recoveries(key);
  write((draft) => ({
    ...draft,
    chips: draft.chips.map((chip) => ({
      ...chip,
      pending: false,
      part: { kind: "text", text: "Finished reading" },
    })),
  }));
  assertEquals(drafts.current(key), emptyDraft());
  assertEquals(parked.draft.chips[0].part, {
    kind: "text",
    text: "Finished reading",
  });
  parked.run();
  assertEquals(drafts.current(key).input, pending.input);
  assertEquals(drafts.recoveries(key), []);
});

Deno.test("draft writers retain session ownership, attachments and invocation-current identity across delayed painting", () => {
  const queued: (() => void)[] = [];
  const drafts = createDrafts((initial) => {
    const state = createState(initial);
    return {
      ...state,
      update: (change) => {
        queued.push(() => state.update(change));
      },
    };
  });
  const a = drafts.writer("server-a/session"),
    b = drafts.writer("server-b/session");
  const first = a((draft) => ({
    ...draft,
    input: "A",
    agent: "plan",
    chips: [{
      id: "upload",
      start: 0,
      end: 1,
      label: "A",
      pending: true,
      part: { kind: "text", text: "bytes" },
    }],
  }));
  b((draft) => ({ ...draft, input: "B", mode: "shell" }));
  assertStrictEquals(a((draft) => draft), first);
  a((draft) => ({
    ...draft,
    input: draft.input + " edited",
    chips: draft.chips.map((chip) => ({ ...chip, pending: false })),
  }));
  a((current) => current === first ? { ...current, input: "" } : current);
  assertEquals(drafts.get("server-a/session").input, "A edited");
  assertEquals(drafts.get("server-a/session").chips[0].pending, false);
  assertEquals(drafts.get("server-a/session").agent, "plan");
  assertEquals(drafts.get("server-b/session").input, "B");
  assertEquals(drafts.get("server-b/session").mode, "shell");
  queued.forEach((paint) => paint());
  assertEquals(drafts.get("server-a/session").input, "A edited");
});

Deno.test("prompt serialization rebases mention offsets after expanded paste text and keeps recalled bytes", async () => {
  const blank = createDrafts().get("mention-proof");
  const parts = serialize({
    ...blank,
    input: "[Paste] @f",
    chips: [
      {
        id: "paste",
        label: "[Paste]",
        start: 0,
        end: 7,
        part: { kind: "text", text: "longer paste bytes" },
      },
      {
        id: "file",
        label: "@f",
        start: 8,
        end: 10,
        part: {
          kind: "file",
          source: "history",
          name: "original.txt",
          mime: "text/plain",
          size: 4,
          messageID: "message",
          partID: "part",
        },
      },
    ],
  });
  const text = parts[0].kind === "text" ? parts[0].text : "";
  assertEquals(text, "longer paste bytes @f");
  const expected = { start: text.indexOf("@f"), end: text.length, text: "@f" };
  assertEquals(parts[1].mention, expected);
  const prepared = await prepareAttachments(
    parts,
    "local",
    { maxrefs: 2, maxbytes: 100, concurrency: 1 },
    (_server, refs) =>
      Promise.resolve(
        refs.map((ref) => ({
          ref,
          part: {
            kind: "file",
            source: "upload",
            name: "original.txt",
            mime: "text/plain",
            dataBase64: "c2FmZQ==",
          },
        })),
      ),
  );
  assertEquals(prepared[1], {
    kind: "file",
    source: "upload",
    name: "original.txt",
    mime: "text/plain",
    dataBase64: "c2FmZQ==",
    mention: expected,
  });
});
Deno.test("the prompt-backed writer does not replace its empty draft during a read", async () => {
  const drafts = createDrafts(undefined, {
    scope: "prompt-owner-test",
    savePrompts() {},
    unavailable() {},
  });
  const key = "local/history", write = drafts.writer(key);
  const read = () => write((draft) => draft);
  const before = read();
  await Promise.resolve();
  if (read() !== before) {
    throw new Error("Draft identity changed without editing");
  }
});

Deno.test("2.345: every change of a selection field is a new choice, even back to an earlier value", () => {
  let stamps = 0;
  const stamp = () => ++stamps;
  const first = { provider: "fixture", model: "first" };
  const second = { provider: "fixture", model: "second" };
  const a = { ...emptyDraft(), model: first };
  const b = { ...a, model: second };
  let choices = stampChoices({}, emptyDraft(), a, stamp);
  assertEquals(choices, { model: 1 });
  assertStrictEquals(
    stampChoices(choices, a, { ...a, model: { ...first }, input: "x" }, stamp),
    choices,
  );
  choices = stampChoices(choices, a, b, stamp);
  choices = stampChoices(choices, b, a, stamp);
  assertEquals(choices, { model: 3 });
  // An own undefined variant is an explicit Default: a choice of its own.
  assertEquals(stampChoices({}, a, { ...a, variant: undefined }, stamp), {
    variant: 4,
  });
  const unchanged = choiceUnchanged(choices, { model: 1 });
  assertEquals(unchanged("model"), false);
  assertEquals(unchanged("agent"), true);
  assertEquals(choiceUnchanged(choices, undefined)("model"), true);
  assertStrictEquals(consumeSentDraftSelection(a, a, unchanged), a);
  assertEquals(consumeSentDraftSelection(a, a), emptyDraft());
});

Deno.test("2.345: Send A, pick B, pick A again before the receipt keeps the deliberate A", () => {
  const drafts = createDrafts(createState, {
    scope: "reselect-before-receipt",
    unavailable() {},
    savePrompts() {},
  });
  const key = "local/selected";
  const first = { provider: "fixture", model: "first" };
  const second = { provider: "fixture", model: "second" };
  const sent = drafts.writer(key)({
    ...emptyDraft(),
    model: first,
    variant: "high",
  });
  const capture = drafts.captureSend(key, sent);
  drafts.writer(key)((current) => ({ ...current, model: second }));
  drafts.writer(key)((current) => ({ ...current, model: first }));
  drafts.consumeSentSelection(key, capture.draft, capture.choices);
  // The untouched variant was the sent one; the model is a new choice.
  assertEquals(drafts.current(key), { ...emptyDraft(), model: first });
  const again = drafts.captureSend(key, drafts.current(key));
  drafts.consumeSentSelection(key, again.draft, again.choices);
  assertEquals(drafts.current(key), emptyDraft());
});
