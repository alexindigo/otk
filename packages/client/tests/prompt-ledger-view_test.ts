// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import {
  ledgerLabel,
  type LedgerState,
  type OutboxItem,
  type PromptSelection,
  type UserMessage,
} from "@otk/protocol";
import {
  commandProgress,
  confirmedSelections,
  createPromptLedgerView,
  isUnstartedOutboxItem,
  runningCommands,
  selectionConfirmed,
  shouldCancelRetiredSend,
} from "../prompt-ledger-view.ts";
import { deliveryLabel, promptView, recallLimit } from "../prompt-view.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";
import type { TranscriptOwner } from "../transcript.ts";
import { effectiveSelection, submittedChoices } from "../prompt-selection.ts";
import { emptyDraft } from "../drafts.ts";
import {
  createPromptRecords,
  type LocalPromptRecord,
} from "../prompt-record.ts";
import {
  createSessionActions,
  isSessionOperationActive,
} from "../session-actions.ts";
import type { ServerResources } from "../server-resources.ts";
import type { CurrentClient } from "../current.ts";

function item(
  messageID: string,
  state: LedgerState,
  extra: Partial<OutboxItem> = {},
): OutboxItem {
  return {
    messageID,
    state,
    createdAt: 1,
    intent: "queue",
    parts: [{ kind: "text", text: messageID }],
    ...extra,
  };
}

function fixture(
  localRecord: (id: string) => LocalPromptRecord | undefined = () => undefined,
) {
  const projection = createTranscriptProjection();
  const listeners = new Set<() => void>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const transcript = {
    state: { headRevision: 0 } as {
      headRevision?: number;
      latestPrompt?: PromptSelection & { id: string };
      info?: {
        selection?: PromptSelection;
        notices?: import("@otk/protocol").ContentSession["notices"];
      };
    },
    projection,
    send(value: import("../pending-send.ts").PendingSend) {
      projection.send(value);
      publish();
    },
    cancelSend(messageID: string) {
      projection.cancelSend(messageID);
      publish();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as TranscriptOwner;
  const calls: string[][] = [];
  const committed: UserMessage[] = [];
  const done = () => Promise.resolve(true);
  const view = createPromptLedgerView({
    target: { sidecarId: "server", sessionID: "opcv2-root" },
    transcript: () => transcript,
    committed: (message) => committed.push(message),
    localRecord,
    nativeRecall: () => true,
    ports: {
      recall: (id) => (calls.push(["recall", id]), done()),
      check: (id) => (calls.push(["check", id]), done()),
      consent: (
        id,
        boundary,
      ) => (calls.push(["consent", id, boundary]), done()),
      resend: (id) => (calls.push(["resend", id]), done()),
      edit: (id) => calls.push(["edit", id]),
      sendLocalAgain: (id) => (calls.push(["again", id]), done()),
      cancelLocal: (id) => (calls.push(["cancelLocal", id]), done()),
    },
  });
  const applySelection = (id: string, selection: PromptSelection) => {
    transcript.state.latestPrompt = { id, ...selection };
    publish();
  };
  const applyLive = (selection: PromptSelection) => {
    Object.assign(transcript.state, { info: { selection } });
    publish();
  };
  const reconcileHead = (
    notices?: import("@otk/protocol").ContentSession["notices"],
  ) => {
    transcript.state.headRevision = (transcript.state.headRevision ?? 0) + 1;
    Object.assign(transcript.state, {
      info: {
        ...transcript.state.info,
        ...(notices ? { notices } : { notices: undefined }),
      },
    });
    publish();
  };
  return {
    view,
    projection,
    calls,
    committed,
    publish,
    applySelection,
    applyLive,
    reconcileHead,
  };
}

Deno.test("unstarted IDs include in-flight and recallable native pending, never started or uncertain", () => {
  const f = fixture();
  const rows = [
    item("admitted", { phase: "admitted" }),
    item("waiting", { phase: "waiting", reason: "current-reply" }),
    item("handed", { phase: "handed", evidence: "in-flight" }),
    item("accepted", { phase: "accepted", evidence: "native-inbox" }, {
      recallable: true,
    }),
    item("ack", { phase: "handed", evidence: "acknowledged" }),
    item("owned", { phase: "accepted", evidence: "native-history" }),
    item("unknown", { phase: "unknown", evidence: "no-receipt" }),
    item("failed", { phase: "settled", result: "failed", reason: "no" }),
  ];
  try {
    assertEquals(
      rows.filter(isUnstartedOutboxItem).map((row) => row.messageID),
      ["admitted", "waiting", "handed", "accepted"],
    );
    f.view.frame(rows);
    assertEquals(f.view.unstarted(), [
      "admitted",
      "waiting",
      "handed",
      "accepted",
    ]);
  } finally {
    f.view.stop();
  }
});

Deno.test("local Sending Recall uses its cancellation port rather than Edit", async () => {
  const row: LocalPromptRecord = {
    messageID: "local",
    session: "server/sess-1",
    phase: "sending",
    content: emptyDraft(),
  };
  const f = fixture(() => row);
  try {
    f.view.local(row);
    f.view.run(row.messageID, "recall");
    await Promise.resolve();
    assertEquals(f.calls, [["cancelLocal", "local"]]);
  } finally {
    f.view.stop();
  }
});

Deno.test("admitted choices stay visible until the native echo without becoming Send edits", () => {
  const { view, applySelection } = fixture();
  const old = { provider: "fixture", model: "old" };
  const next = { provider: "fixture", model: "next" };
  const later = { provider: "fixture", model: "later" };
  const first = item("first", { phase: "admitted" });
  applySelection("previous", { model: old });
  view.adopt(first, { model: next, selectionEdits: ["model"] });

  const projected = effectiveSelection(emptyDraft(), {
    agents: [],
    context: { model: old, admittedSelection: view.pendingSelection() },
  });
  assertEquals(projected.model.value, next);
  assertEquals(projected.model.source, "pending");
  assertEquals(submittedChoices(projected).selectionEdits, []);
  assertEquals(submittedChoices(projected).model, old);
  const edited = effectiveSelection({ ...emptyDraft(), model: later }, {
    agents: [],
    context: { model: old, admittedSelection: view.pendingSelection() },
  });
  assertEquals(edited.model.value, later);
  assertEquals(submittedChoices(edited).selectionEdits, ["model"]);

  const second = item("second", { phase: "admitted" });
  view.adopt(second, { model: old, selectionEdits: ["model"] });
  assertEquals(view.pendingSelection(), { model: old });
  applySelection("first", { model: next });
  assertEquals(view.pendingSelection(), { model: old });
  view.frame([second], [{
    messageID: "first",
    state: {
      phase: "started",
      evidence: "native-promotion",
    },
  }]);
  view.frame([], [{
    messageID: "second",
    state: {
      phase: "withdrawn",
      by: "recall",
    },
  }]);
  assertEquals(view.pendingSelection(), undefined);

  view.adopt(item("third", { phase: "admitted" }), {
    model: later,
    selectionEdits: ["model"],
  });
  applySelection("unrelated-prompt", { model: later });
  assertEquals(view.pendingSelection(), undefined);
  view.stop();
});

Deno.test("applied model recency survives the ledger-to-native handoff", () => {
  for (const frameFirst of [true, false]) {
    const { view, projection, committed, publish } = fixture();
    const sessionID = "opcv2-root";
    const pending = { phase: "handed", evidence: "in-flight" } as const;
    const model = { provider: "actual", model: "applied" };
    const user = (id: string): UserMessage => ({
      id,
      role: "user",
      sessionID,
      time: { created: 1 },
      parts: [],
    });
    const deliver = (message: UserMessage) => {
      projection.apply({ op: "message.upsert", message });
      publish();
    };
    const message = user("mine");
    view.local({
      session: `server/${sessionID}`,
      messageID: message.id,
      phase: "sending",
      content: { ...emptyDraft(), input: "send me" },
    });
    view.frame([item(message.id, pending)]);
    view.acknowledged(message.id);
    if (frameFirst) view.frame([]);
    deliver({ ...message, model, inbox: { delivery: "queue" } });
    deliver(message); // Native history can arrive before the applied model.
    assertEquals(committed, []);
    const applied = { ...message, model };
    deliver(applied);
    if (!frameFirst) view.frame([]);
    deliver(applied);
    view.frame([item("other-tab", pending)]);
    deliver({ ...user("other-tab"), model });
    assertEquals(committed.map(({ id, model }) => ({ id, model })), [{
      id: message.id,
      model,
    }]);
    view.stop();
  }
});

Deno.test("Stop takes back only prompts that have not reached native", () => {
  const { view } = fixture();
  view.frame([
    item("admitted", { phase: "admitted" }),
    item("held", { phase: "waiting", reason: "current-reply" }),
    item("consent", { phase: "waiting", reason: "consent" }),
    item("handing", { phase: "handed", evidence: "in-flight" }),
    item("queued", { phase: "accepted", evidence: "native-inbox" }),
    item("unknown", { phase: "unknown", evidence: "no-receipt" }),
    item("failed", { phase: "settled", result: "failed", reason: "No" }),
  ]);
  assertEquals(view.unstarted(), ["admitted", "held", "consent", "handing"]);
  view.frame([]);
  assertEquals(view.unstarted(), []);
  view.stop();
});

Deno.test("ledger frames retain unrelated rows, pending bodies and unchanged Stop membership", () => {
  const { view, projection } = fixture();
  const a = item("a", { phase: "waiting", reason: "current-reply" });
  const b = item("b", { phase: "waiting", reason: "earlier-prompt" });
  view.frame([a, b]);
  const aSend = projection.entry("a")?.send;
  const bSend = projection.entry("b")?.send;
  const aView = view.view("a", "a");
  const bView = view.view("b", "b");
  const unstarted = view.unstarted();
  const revision = view.revision;
  assert(aSend && bSend && aView && bView);

  view.frame(structuredClone([a, b]));
  assertEquals(view.revision, revision);
  for (let index = 0; index < 12; index++) {
    view.frame(structuredClone([
      a,
      {
        ...b,
        state: {
          phase: "waiting",
          reason: index % 2 ? "consent" : "earlier-prompt",
        },
      },
    ]));
    assertStrictEquals(projection.entry("a")?.send, aSend);
    assertStrictEquals(projection.entry("b")?.send, bSend);
    assertStrictEquals(view.view("a", "a"), aView);
    assertStrictEquals(view.unstarted(), unstarted);
  }
  assertNotStrictEquals(view.view("b", "b"), bView);
  assertEquals(
    view.view("b", "b")?.notice,
    "Earlier conversation not saved. Send anyway or Edit.",
  );

  view.frame([a, {
    ...b,
    parts: [{ kind: "text", text: "server correction" }],
  }]);
  assertNotStrictEquals(projection.entry("b")?.send, bSend);
  assertStrictEquals(projection.entry("a")?.send, aSend);
  view.frame([a], [{
    messageID: "b",
    state: { phase: "withdrawn", by: "recall" },
  }]);
  assertEquals(view.unstarted(), ["a"]);
  assertEquals(projection.entry("b"), undefined);
  assertEquals(view.view("b", "b"), undefined);
  view.stop();
});

Deno.test("a durable branch hold offers Send anyway bound to this ID and boundary, and Edit recalls it", async () => {
  const { view, calls } = fixture();
  view.frame([
    item("prompt", { phase: "waiting", reason: "consent" }, {
      consentBoundary: "exact",
      recallable: true,
    }),
  ]);
  const shown = view.view("prompt", "prompt")!;
  assertEquals(
    shown.notice,
    "Earlier conversation not saved. Send anyway or Edit.",
  );
  assertEquals(shown.actions.sendAnyway.enabled, true);
  assertEquals(shown.actions.recall.label, "Edit");
  view.run("prompt", "sendAnyway");
  // One action at a time per prompt: the next waits for the first to settle.
  assertEquals(
    view.view("prompt", "prompt")!.actions.sendAnyway.enabled,
    false,
  );
  view.run("prompt", "recall");
  await Promise.resolve();
  await Promise.resolve();
  view.run("prompt", "recall");
  assertEquals(calls, [["consent", "prompt", "exact"], ["recall", "prompt"]]);
  view.stop();
});

Deno.test("D87: only the tab that sent a prompt reports its rejection", () => {
  const { view } = fixture((id) =>
    id === "mine"
      ? {
        session: "server/opcv2-root",
        messageID: "mine",
        phase: "sending",
        content: { ...emptyDraft(), input: "mine" },
      }
      : undefined
  );
  view.frame([
    item("another-tab", {
      phase: "settled",
      result: "failed",
      reason: "Invalid selection",
    }),
  ]);
  assertEquals(view.submitted("another-tab"), false);
  assertEquals(
    view.view("another-tab", "x")?.notice,
    "Not sent: Invalid selection",
  );
  view.local({
    session: "server/opcv2-root",
    messageID: "mine",
    phase: "sending",
    content: { ...emptyDraft(), input: "mine" },
  });
  assertEquals(view.submitted("mine"), true);
  view.stop();
});

Deno.test("D117 moves the restored Sending bubble to the ledger record without a gap or browser mirror", async () => {
  const local: LocalPromptRecord = {
    session: "server/opcv2-root",
    messageID: "restored",
    phase: "sending",
    content: { ...emptyDraft(), input: "Kept input" },
  };
  let durable = [local.messageID];
  const published: Array<[boolean, string | undefined, string[]]> = [];
  const prompts = createPromptRecords({
    save(rows) {
      durable = rows.map((row) => row.messageID);
    },
    publish() {
      observe();
    },
  });
  const { view, projection } = fixture((id) => {
    const row = prompts.get(id);
    return row?.phase === "merged" ? undefined : row;
  });
  function observe() {
    published.push([
      !!projection.entry(local.messageID)?.send,
      view.view(local.messageID, "Kept input")?.label,
      durable,
    ]);
  }
  prompts.restore([local]);
  view.local(local);
  assertEquals(
    view.view(local.messageID, "Kept input")?.label,
    "Sending to OTK",
  );
  assertEquals(
    projection.entry(local.messageID)?.send?.message.id,
    local.messageID,
  );
  published.length = 0;
  const stop = view.subscribe(observe);
  try {
    await prompts.reconcile(local.messageID, () =>
      Promise.resolve({
        handoff() {
          view.adopt(item(local.messageID, { phase: "admitted" }));
        },
      }));
    assertEquals(prompts.get(local.messageID), undefined);
    assert(published.length > 0);
    for (const snapshot of published) {
      assertEquals(snapshot, [true, "Received by OTK", []]);
    }
    view.frame([], [{
      messageID: local.messageID,
      state: { phase: "started", evidence: "native-promotion" },
    }]);
    assertEquals(
      projection.entry(local.messageID)?.send?.message.id,
      local.messageID,
    );
  } finally {
    stop();
    view.stop();
  }
});

Deno.test("2.254: Copy uses the prompt's own text in every state, including Sending", () => {
  const states: LedgerState[] = [
    { phase: "admitted" },
    { phase: "waiting", reason: "current-reply" },
    { phase: "handed", evidence: "in-flight" },
    { phase: "accepted", evidence: "native-inbox", ahead: ["notification"] },
    { phase: "unknown", evidence: "no-receipt" },
    { phase: "settled", result: "failed", reason: "No" },
    { phase: "started", evidence: "native-promotion" },
  ];
  for (const state of states) {
    const shown = promptView({ ledger: item("a", state), text: "the text" });
    assertEquals(shown.actions.copy.enabled, true, state.phase);
  }
  for (const phase of ["sending", "not-sent", "recalling"] as const) {
    assertEquals(
      promptView({ local: { phase }, text: "the text" }).actions.copy.enabled,
      true,
      phase,
    );
  }
  assertEquals(promptView({ text: "the text" }).actions.copy.enabled, true);
  assertEquals(promptView({ text: "" }).actions.copy, {
    enabled: false,
    label: "Copy prompt",
    reason: "Nothing to copy",
  });
});

Deno.test("no bare Queued: every pending bubble names its reason or evidence", () => {
  const labels = [
    promptView({ local: { phase: "sending" }, text: "t" }).label,
    promptView({ ledger: item("a", { phase: "admitted" }), text: "t" }).label,
    promptView({
      ledger: item("a", { phase: "waiting", reason: "current-reply" }),
      text: "t",
    }).label,
    promptView({
      ledger: item("a", {
        phase: "accepted",
        evidence: "native-inbox",
        ahead: ["notification"],
      }),
      text: "t",
    }).label,
    promptView({ text: "t", nativePending: true }).label,
  ];
  assertEquals(labels, [
    "Sending to OTK",
    "Received by OTK",
    "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
    "Waiting in opencode's queue behind notifications",
    "Waiting in opencode's queue",
  ]);
});

Deno.test("every action is present in every state; only enablement and its reason differ", () => {
  const views = [
    promptView({ text: "t" }),
    promptView({ local: { phase: "sending" }, text: "t" }),
    promptView({
      ledger: item("a", { phase: "accepted", evidence: "native-inbox" }, {
        recallable: true,
      }),
      text: "t",
      nativeRecall: true,
    }),
    promptView({
      ledger: item("a", { phase: "unknown", evidence: "not-in-history" }, {
        resendable: true,
      }),
      text: "t",
    }),
  ];
  for (const view of views) {
    assertEquals(Object.keys(view.actions).sort(), [
      "checkSend",
      "copy",
      "recall",
      "recoverDraft",
      "revert",
      "sendAgain",
      "sendAnyway",
    ]);
    for (const action of Object.values(view.actions)) {
      assertEquals(!action.enabled, !!action.reason);
    }
  }
  assertEquals(views[2].actions.recall.enabled, true);
  assertEquals(views[3].actions.sendAgain.enabled, true);
  assert(views[3].notice?.includes("may create a duplicate"));
  // D116: unknown delivery keeps Recover draft.
  assertEquals(views[3].actions.recoverDraft.enabled, true);
});

Deno.test("Recall names the adapter's limit when it cannot take a prompt back", () => {
  assertEquals(
    recallLimit({ phase: "accepted", evidence: "native-history" }),
    "opencode 1.x can't take back a prompt once it is handed over",
  );
  assertEquals(
    recallLimit({ phase: "accepted", evidence: "native-inbox" }, true),
    undefined,
  );
  assertEquals(
    recallLimit({ phase: "started", evidence: "native-promotion" }, true),
    "Already started",
  );
  assertEquals(recallLimit({ phase: "admitted" }), undefined);
});

Deno.test("a receipt that arrives after the ledger's frame republishes the bubble from the record", () => {
  let record: LocalPromptRecord | undefined = {
    session: "server/opcv2-root",
    messageID: "late",
    phase: "sending",
    content: { ...emptyDraft(), input: "Late receipt" },
  };
  const { view } = fixture((id) => id === "late" ? record : undefined);
  let published = 0;
  const stop = view.subscribe(() => published++);
  view.local(record);
  view.frame([item("late", { phase: "waiting", reason: "current-reply" })]);
  // This tab's Send is still unanswered: its own record speaks.
  assertEquals(view.view("late", "Late receipt")?.label, "Sending to OTK");
  const before = published;
  record = undefined;
  view.adopt(item("late", { phase: "admitted" }));
  view.acknowledged("late");
  assert(published > before);
  assertEquals(
    view.view("late", "Late receipt")?.label,
    "Sends when the current reply finishes (opencode 1.x can't queue). Recall works until then.",
  );
  assertEquals(view.unstarted(), ["late"]);
  stop();
  view.stop();
});

Deno.test("a late receipt cannot restore a prompt the ledger has removed", () => {
  let record: LocalPromptRecord | undefined = {
    session: "server/opcv2-root",
    messageID: "late",
    phase: "sending",
    content: { ...emptyDraft(), input: "Late receipt" },
  };
  const { view } = fixture((id) => id === "late" ? record : undefined);
  view.local(record);
  view.frame([item("late", { phase: "started", evidence: "native-reply" })]);
  view.frame([]);
  record = undefined;
  view.adopt(item("late", { phase: "admitted" }));
  view.acknowledged("late");
  assertEquals(view.unstarted(), []);
  assertEquals(view.view("late", "Late receipt"), undefined);
  view.stop();
});

Deno.test("an exact retirement outlasts its late receipt, not a new Send with the same ID", () => {
  const sending: LocalPromptRecord = {
    session: "server/opcv2-root",
    messageID: "recalled",
    phase: "sending",
    content: { ...emptyDraft(), input: "Recall and resend" },
  };
  let record: LocalPromptRecord | undefined = sending;
  const { view } = fixture((id) =>
    id === sending.messageID ? record : undefined
  );
  const admitted = item(sending.messageID, { phase: "admitted" });
  view.local(sending);
  view.frame([], [{
    messageID: sending.messageID,
    state: { phase: "withdrawn", by: "recall" },
  }]);
  record = undefined;
  view.adopt(admitted);
  view.acknowledged(sending.messageID);
  assertEquals(view.unstarted(), []);

  record = sending;
  view.local(sending);
  record = undefined;
  view.adopt(admitted);
  view.acknowledged(sending.messageID);
  assertEquals(view.unstarted(), [sending.messageID]);
  view.stop();
});

Deno.test("only a Send this tab starts moves the transcript; a restored record does not", () => {
  const { view } = fixture();
  const record: LocalPromptRecord = {
    session: "server/opcv2-root",
    messageID: "mine",
    phase: "sending",
    content: { ...emptyDraft(), input: "mine" },
  };
  view.local({ ...record, messageID: "restored" });
  assertEquals(view.follow, 0);
  view.local(record, { key: "request", clientID: "tab" });
  assertEquals(view.follow, 1);
  view.local({ ...record, phase: "not-sent" }, {
    key: "request",
    clientID: "tab",
  });
  assertEquals(view.follow, 1);
  view.stop();
});

Deno.test("only a prompt waiting for its turn is marked queued; sending, started and failed are not", () => {
  const waits = (state: LedgerState) =>
    !!promptView({ ledger: item("a", state), text: "t" }).waiting;
  assertEquals(waits({ phase: "admitted" }), true);
  assertEquals(waits({ phase: "waiting", reason: "current-reply" }), true);
  assertEquals(waits({ phase: "accepted", evidence: "native-inbox" }), true);
  assertEquals(waits({ phase: "handed", evidence: "in-flight" }), false);
  assertEquals(
    waits({ phase: "started", evidence: "native-promotion" }),
    false,
  );
  assertEquals(
    waits({ phase: "settled", result: "failed", reason: "No" }),
    false,
  );
  assertEquals(waits({ phase: "waiting", reason: "consent" }), false);
  assertEquals(
    !!promptView({ local: { phase: "sending" }, text: "t" }).waiting,
    false,
  );
  assertEquals(!!promptView({ text: "t", nativePending: true }).waiting, true);
  assertEquals(!!promptView({ text: "t" }).waiting, false);
});

// Moved from the legacy delivery owner's ownsFailure (D113).
Deno.test("a rejected record's bubble owns its failure; no other outlet repeats it", () => {
  const view = createPromptLedgerView({
    target: { sidecarId: "local", sessionID: "opcv2-ses_view" },
    transcript: () => undefined,
    localRecord: () => undefined,
    nativeRecall: () => true,
    ports: {} as Parameters<typeof createPromptLedgerView>[0]["ports"],
  });
  const failure = {
    code: "native.refused",
    retry: "new-intent",
    diagnosticID: "refused-command",
  } as const;
  assertEquals(view.ownsFailure("refused-command"), false);
  view.rejected("msg_rejectedrejectedrejec", failure);
  assertEquals(view.ownsFailure("refused-command"), true);
  assertEquals(view.ownsFailure("unrelated"), false);
  // The bubble keeps it after its row leaves the ledger's frame.
  view.frame([]);
  assertEquals(view.ownsFailure("refused-command"), true);
  view.stop();
});

Deno.test("D119: a handed command whose adapter cannot keep its ID leaves its row to native's message", () => {
  const { view, projection } = fixture();
  const id = "msg_commandcommandcommand";
  try {
    view.frame([item(id, { phase: "admitted" }, { kind: "command" })]);
    assertEquals(projection.entry(id)?.send?.message.id, id);
    view.frame([
      item(id, { phase: "handed", evidence: "in-flight" }, {
        kind: "command",
        nativeBubble: true,
      }),
    ]);
    assertEquals(projection.entry(id)?.send, undefined);
  } finally {
    view.stop();
  }
});

Deno.test("a command or shell command native is running keeps the composer's Stop and progress", () => {
  const handed = { phase: "handed", evidence: "in-flight" } as const;
  const items = [
    item("msg_shellshellshellshellsh", handed, { kind: "shell" }),
    item("msg_promptpromptpromptpro", handed),
    item("msg_commandcommandcommand", {
      phase: "started",
      evidence: "native-reply",
    }, {
      kind: "command",
    }),
  ];
  assertEquals(runningCommands(items), ["msg_shellshellshellshellsh"]);
  assertEquals(commandProgress({ running: () => ["x"] }), "Running command");
  assertEquals(commandProgress({ running: () => [] }), undefined);
  assertEquals(commandProgress(undefined), undefined);
});

// Axiom 4 (user feedback on landing 1): "Started" on a settled prompt means
// nothing to the person. Only states that need attention are labeled.
Deno.test("a started prompt shows no delivery label; its state stays in the description", () => {
  for (
    const evidence of [
      "native-reply",
      "native-promotion",
      "adapter-completed",
    ] as const
  ) {
    const view = promptView({
      ledger: item("a", { phase: "started", evidence }),
      text: "t",
    });
    assertEquals(view.label, undefined);
    assertEquals(view.description, "Started");
  }
  assertEquals(
    deliveryLabel({ phase: "settled", result: "ok", reason: "" }),
    undefined,
  );
  assertEquals(deliveryLabel({ phase: "withdrawn", by: "recall" }), undefined);
  // Still labeled while it needs attention.
  assertEquals(
    deliveryLabel({ phase: "accepted", evidence: "native-inbox" }),
    "Waiting in opencode's queue",
  );
  assertEquals(
    deliveryLabel({ phase: "waiting", reason: "shell-running" }),
    "Waiting for the shell command to finish",
  );
});

Deno.test("addendum 6: a restored Send handed over again keeps one bubble and its row key", () => {
  const local: LocalPromptRecord = {
    session: "server/opcv2-root",
    messageID: "resumed",
    phase: "sending",
    content: { ...emptyDraft(), input: "Resumed input" },
  };
  const { view, projection } = fixture(() => local);
  try {
    // Restored after a reload: shown under its own ID.
    view.local(local);
    const restored = projection.entry(local.messageID)?.send?.intent;
    // The pump hands it over again under a new request.
    view.local(local, { key: "new-request", clientID: "pump" });
    assertEquals(projection.entry(local.messageID)?.send?.intent, restored);
    assertEquals(
      projection.state.messageIDs.filter((id) => id === local.messageID),
      [local.messageID],
    );
  } finally {
    view.stop();
  }
});

const opus = { provider: "history-provider", model: "historical" };
const neon = { provider: "live-provider", model: "live" };
const sendingRecord = (messageID: string): LocalPromptRecord => ({
  session: "server/root",
  messageID,
  phase: "sending",
  content: { ...emptyDraft(), input: messageID },
});

Deno.test("2.345: a same-ID echo with a historical model never confirms a pending choice", () => {
  const { view, applySelection, applyLive } = fixture();
  applySelection("previous", { model: opus });
  view.adopt(item("msg_b", { phase: "admitted" }), {
    model: neon,
    selectionEdits: ["model"],
  });
  // Native promoted the prompt; its annotation came from the only switch row
  // a revert left behind.
  applySelection("msg_b", { model: opus });
  assertEquals(view.pendingSelection(), { model: neon });
  applyLive({ model: neon });
  assertEquals(view.pendingSelection(), undefined);
  // A later repair of the same prompt neither re-arms nor outranks it.
  applySelection("msg_b", { model: opus });
  assertEquals(view.pendingSelection(), undefined);
  view.stop();
});

Deno.test("2.345: a row native promoted before the receipt still waits for its selection", () => {
  const { view, applyLive } = fixture(sendingRecord);
  view.frame([item("msg_b", { phase: "handed", evidence: "in-flight" })]);
  view.frame([], [{
    messageID: "msg_b",
    state: { phase: "started", evidence: "native-promotion" },
  }]);
  view.adopt(item("msg_b", { phase: "admitted" }), {
    model: neon,
    selectionEdits: ["model"],
  });
  assertEquals(view.pendingSelection(), { model: neon });
  applyLive({ model: neon });
  assertEquals(view.pendingSelection(), undefined);

  // A Send the ledger withdrew before its receipt shows nothing.
  view.frame([], [{
    messageID: "msg_c",
    state: { phase: "withdrawn", by: "recall" },
  }]);
  view.adopt(item("msg_c", { phase: "admitted" }), {
    model: opus,
    selectionEdits: ["model"],
  });
  assertEquals(view.pendingSelection(), undefined);
  view.stop();
});

Deno.test("2.345: a reload or another tab shows a waiting Send's choices from its ledger record", () => {
  const { view, applyLive } = fixture();
  applyLive({ model: opus, variant: "high" });
  const waiting = item("msg_b", { phase: "waiting", reason: "current-reply" }, {
    selection: { model: neon, selectionEdits: ["model"] },
  });
  view.frame([waiting]);
  assertEquals(view.pendingSelection(), { model: neon });
  applyLive({ model: neon });
  assertEquals(view.pendingSelection(), undefined);
  // The same record in a later frame does not show a confirmed choice again.
  view.frame([{
    ...waiting,
    state: { phase: "handed", evidence: "in-flight" },
  }]);
  assertEquals(view.pendingSelection(), undefined);
  // An explicit Default travels as its edit alone.
  applyLive({ model: neon, variant: "high" });
  view.frame([item("msg_c", { phase: "admitted" }, {
    selection: { selectionEdits: ["variant"] },
  })]);
  const pending = view.pendingSelection();
  assertEquals(pending, { variant: undefined });
  assert(pending && Object.hasOwn(pending, "variant"));
  // A failed Send ends its intent.
  view.frame([item("msg_c", {
    phase: "settled",
    result: "failed",
    reason: "No",
  })]);
  assertEquals(view.pendingSelection(), undefined);
  view.stop();
});

Deno.test("2.345: Default is native's to resolve once native has the prompt; a later delivered Send supersedes", () => {
  const { view, applyLive } = fixture();
  const model = { provider: "fixture", model: "configured" };
  applyLive({ model, variant: "low" });
  view.adopt(item("msg_d", { phase: "admitted" }), {
    model,
    variant: undefined,
    selectionEdits: ["model", "variant"],
  });
  // The applied variant from before the Send cannot confirm Default.
  assertEquals(view.pendingSelection(), { model, variant: undefined });
  applyLive({ model, variant: "high" });
  assertEquals(view.pendingSelection(), { model, variant: undefined });
  view.frame([item("msg_d", { phase: "accepted", evidence: "native-inbox" })]);
  assertEquals(view.pendingSelection(), undefined);

  view.adopt(item("msg_e", { phase: "admitted" }), {
    agent: "plan",
    selectionEdits: ["agent"],
  });
  view.adopt(item("msg_f", { phase: "admitted" }), {
    model: neon,
    selectionEdits: ["model"],
  });
  applyLive({ model: neon });
  // Neon alone cannot pass the earlier waiting agent before native has it.
  assertEquals(view.pendingSelection(), { agent: "plan", model: neon });
  view.frame([
    item("msg_f", { phase: "started", evidence: "native-promotion" }),
  ]);
  assertEquals(view.pendingSelection(), undefined);

  view.adopt(item("msg_g", { phase: "admitted" }), {
    model: opus,
    selectionEdits: ["model"],
  });
  view.rejected(
    "msg_g",
    {
      diagnosticID: "diag",
      message: "Refused",
    } as unknown as Parameters<typeof view.rejected>[1],
  );
  assertEquals(view.pendingSelection(), undefined);
  view.stop();
});

Deno.test("2.345: confirmation needs the applied values, in Send order", () => {
  const none = () => false;
  assertEquals(
    selectionConfirmed({ model: opus }, { model: neon }, true),
    false,
  );
  assertEquals(selectionConfirmed(undefined, { model: neon }), false);
  assertEquals(selectionConfirmed({ model: neon }, { model: neon }), true);
  assertEquals(
    selectionConfirmed({ model: neon, variant: "high" }, {
      model: neon,
      variant: undefined,
    }),
    false,
  );
  assertEquals(
    selectionConfirmed({ model: neon, variant: "high" }, {
      model: neon,
      variant: undefined,
    }, true),
    true,
  );
  const pending = [
    ["a", { model: opus }],
    ["b", { model: neon }],
    ["c", { agent: "plan" }],
  ] as const;
  assertEquals(confirmedSelections(pending, { model: neon }, none), []);
  assertEquals(confirmedSelections(pending, { model: opus }, none), ["a"]);
  assertEquals(
    confirmedSelections(pending, { model: neon }, (id) => id === "b"),
    ["a", "b"],
  );
  assertEquals(
    confirmedSelections(
      pending,
      { agent: "plan", model: neon },
      (id) => id === "c",
    ),
    ["a", "b", "c"],
  );
});

Deno.test("2.389: shouldCancelRetiredSend distinguishes immediate cancel, seamless handoff and stale newest-page reconciliation", () => {
  assertEquals(
    shouldCancelRetiredSend({
      final: { phase: "withdrawn", by: "recall" },
      headRevision: 0,
      sinceHeadRevision: 0,
      queueListed: true,
    }),
    true,
  );
  assertEquals(
    shouldCancelRetiredSend({
      final: { phase: "settled", result: "failed", reason: "Refused" },
      headRevision: 0,
      sinceHeadRevision: 0,
      queueListed: true,
    }),
    true,
  );
  // Seamless handoff right when started: keep until a newer newest page proves absence.
  assertEquals(
    shouldCancelRetiredSend({
      final: { phase: "started", evidence: "native-promotion" },
      headRevision: 1,
      sinceHeadRevision: 1,
      queueListed: true,
    }),
    false,
  );
  assertEquals(
    shouldCancelRetiredSend({
      final: { phase: "started", evidence: "native-promotion" },
      headRevision: 2,
      sinceHeadRevision: 1,
      queueListed: false,
    }),
    true,
  );
  // Snapshot omission (no settled): waits for a newer newest page that lists the queue.
  assertEquals(
    shouldCancelRetiredSend({
      final: undefined,
      headRevision: 1,
      sinceHeadRevision: 1,
      queueListed: true,
    }),
    false,
  );
  assertEquals(
    shouldCancelRetiredSend({
      final: undefined,
      headRevision: 2,
      sinceHeadRevision: 1,
      queueListed: true,
    }),
    true,
  );
  assertEquals(
    shouldCancelRetiredSend({
      final: undefined,
      headRevision: 2,
      sinceHeadRevision: 1,
      queueListed: false,
    }),
    false,
  );
});

Deno.test("2.389: retired outbox rows cancel orphaned PendingSends once a newer newest page omits them", () => {
  const { view, projection, reconcileHead } = fixture();
  try {
    // 1. Settled failed retirement drops the pending bubble immediately.
    view.frame([item("failed_row", { phase: "admitted" })]);
    assertEquals(
      projection.entry("failed_row")?.send?.message.id,
      "failed_row",
    );
    view.frame([], [{
      messageID: "failed_row",
      state: { phase: "settled", result: "failed", reason: "No" },
    }]);
    assertEquals(projection.entry("failed_row"), undefined);

    // 2. Started retirement keeps the pending bubble for live handoff, then drops
    // it if a newer newest page arrives without the prompt (scrolled above window).
    view.frame([
      item("started_row", { phase: "handed", evidence: "in-flight" }),
    ]);
    view.frame([], [{
      messageID: "started_row",
      state: { phase: "started", evidence: "native-promotion" },
    }]);
    assertEquals(
      projection.entry("started_row")?.send?.message.id,
      "started_row",
    );
    reconcileHead();
    assertEquals(projection.entry("started_row"), undefined);

    // 3. Empty outbox snapshot before newest page (reconnect order A): drops once
    // the fresh newest page reconciles without the prompt.
    view.frame([
      item("snap_a", { phase: "accepted", evidence: "native-inbox" }),
    ]);
    view.frame([]);
    assertEquals(projection.entry("snap_a")?.send?.message.id, "snap_a");
    reconcileHead();
    assertEquals(projection.entry("snap_a"), undefined);

    // 4. Newest page before empty outbox snapshot (reconnect order B): drops as
    // soon as the empty outbox snapshot retires the stale row.
    view.frame([
      item("snap_b", { phase: "accepted", evidence: "native-inbox" }),
    ]);
    reconcileHead();
    assertEquals(projection.entry("snap_b")?.send?.message.id, "snap_b");
    view.frame([]);
    assertEquals(projection.entry("snap_b"), undefined);

    // 5. If the server could not read the native queue, a snapshot omission does
    // not evict a potentially still-queued prompt.
    view.frame([
      item("unsupported_q", { phase: "accepted", evidence: "native-inbox" }),
    ]);
    view.frame([]);
    reconcileHead([{
      code: "queued-messages.unsupported",
      retry: "none",
      diagnosticID: "diag",
      facts: {
        actionLabel: "Loading queued messages",
        target: { sessionID: "tstv1-root" },
        reason: "Queued messages aren't available on this server.",
        origin: "session",
      },
    }]);
    assertEquals(
      projection.entry("unsupported_q")?.send?.message.id,
      "unsupported_q",
    );
  } finally {
    view.stop();
  }
});

Deno.test("prompt-ledger-view reads dynamic transcript in view(), rebinds via syncTranscript(), and notifies on inbox.delivery changes", () => {
  let attached: TranscriptOwner | undefined;
  let idle = false;
  const projection = createTranscriptProjection();
  const listeners = new Set<() => void>();
  const notifyTranscript = () => {
    for (const listener of listeners) listener();
  };
  const liveTranscript = {
    state: { headRevision: 0 },
    projection,
    send(value: import("../pending-send.ts").PendingSend) {
      projection.send(value);
      notifyTranscript();
    },
    cancelSend(messageID: string) {
      projection.cancelSend(messageID);
      notifyTranscript();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as TranscriptOwner;

  const view = createPromptLedgerView({
    target: { sidecarId: "s", sessionID: "tstv1-root" },
    transcript: () => attached,
    localRecord: () => undefined,
    nativeRecall: () => true,
    sessionIdle: () => idle,
    ports: {
      recall: () => Promise.resolve(),
      check: () => Promise.resolve(),
      consent: () => Promise.resolve(),
      resend: () => Promise.resolve(),
      edit: () => {},
      sendLocalAgain: () => Promise.resolve(),
    },
  });
  let notifications = 0;
  const stopSub = view.subscribe(() => notifications++);
  try {
    // Frame arrives before transcript attaches.
    view.frame([
      item("m_1", { phase: "accepted", evidence: "native-inbox" }, {
        intent: "queue",
      }),
    ]);
    assertEquals(listeners.size, 0);

    // Attach transcript dynamically; view() reads it without mutating binding (no subscribe side effect).
    attached = liveTranscript;
    projection.reset([{
      id: "m_1",
      sessionID: "tstv1-root",
      role: "user",
      inbox: { delivery: "steer" },
      time: { created: 1 },
      parts: [{ id: "p1", kind: "text", synthetic: false, blocks: [] }],
    }]);
    const revBeforeRead = view.revision;
    const readView = view.view("m_1", "m_1");
    assertEquals(readView?.label, "Steering at the next step");
    assertEquals(view.revision, revBeforeRead);
    assertEquals(listeners.size, 0);

    // syncTranscript() binds cleanly outside reads and observes future delivery changes.
    view.syncTranscript();
    assertEquals(listeners.size, 1);
    const notesBeforeChange = notifications;
    projection.apply({
      op: "message.upsert",
      message: {
        id: "m_1",
        sessionID: "tstv1-root",
        role: "user",
        inbox: { delivery: "queue" },
        time: { created: 1 },
        parts: [{ id: "p1", kind: "text", synthetic: false, blocks: [] }],
      },
    });
    notifyTranscript();
    assert(notifications > notesBeforeChange);
    assertEquals(
      view.view("m_1", "m_1")?.label,
      ledgerLabel({ phase: "accepted", evidence: "native-inbox" }, "queue"),
    );

    // Idle transition updates label to paused idle wording.
    idle = true;
    const idleView = view.view("m_1", "m_1");
    assertEquals(idleView?.label, "Queued while session is idle");
    assertEquals(idleView?.paused, true);
  } finally {
    stopSub();
    view.stop();
  }
});

Deno.test("isSessionOperationActive and session-actions resumingQueue / resumeQueue deduplicate and react to RequestTracker", async () => {
  assertEquals(
    isSessionOperationActive(
      [{ state: { method: "session.resumeQueue", phase: "running" } }],
      "session.resumeQueue",
    ),
    true,
  );
  assertEquals(
    isSessionOperationActive(
      [
        { state: { method: "session.resumeQueue", phase: "succeeded" } },
        { state: { method: "session.resumeQueue", phase: "failed" } },
        { state: { method: "session.resumeQueue", phase: "released" } },
      ],
      "session.resumeQueue",
    ),
    false,
  );

  const target = { sidecarId: "local", sessionID: "tstv1-q" };
  let operations: { state: { method: string; phase: string } }[] = [];
  const reqListeners = new Set<() => void>();
  const notifyRequests = () => {
    for (const fn of reqListeners) fn();
  };
  let rpcCalls = 0;
  const gate = Promise.withResolvers<{ outcome: "resumed" }>();
  const sessionListeners = new Set<() => void>();
  let syncedTranscript: TranscriptOwner | undefined;
  const resources = {
    sidecars: {
      subscribe: () => () => {},
      connection: () => ({
        rpc: {
          intent: () => "intent-1",
          call(method: string) {
            if (method === "session.resumeQueue") {
              rpcCalls++;
              return gate.promise;
            }
            return Promise.resolve(null);
          },
        },
        requests: {
          operations: () => operations,
          subscribe(listener: () => void) {
            reqListeners.add(listener);
            return () => reqListeners.delete(listener);
          },
        },
      }),
    },
    entry: () => ({ directory: "/repo" }),
    inbox: () => ({
      entities: new Map(),
      act: (_path: string, run: () => Promise<unknown>) => run(),
    }),
    advertised: () => true,
  } as unknown as ServerResources;
  const actions = createSessionActions({
    resources,
    session: {
      state: { selection: target, content: {} } as never,
      transcripts: { get: () => syncedTranscript } as never,
      subscribe(listener: (state: never) => void) {
        const fn = () => listener(undefined as never);
        sessionListeners.add(fn);
        return () => {
          sessionListeners.delete(fn);
        };
      },
    },
    current: {
      context: () => ({ selection: target }),
    } as unknown as CurrentClient,
  });

  try {
    assertEquals(sessionListeners.size, 1);
    assertEquals(actions.resumingQueue(target), false);

    // Reload-restored / external RequestTracker operation turns resumingQueue true immediately.
    operations = [{
      state: { method: "session.resumeQueue", phase: "running" },
    }];
    notifyRequests();
    assertEquals(actions.resumingQueue(target), true);
    assertEquals(
      await actions.resumeQueue(target),
      { outcome: "already-running" },
    );
    assertEquals(rpcCalls, 0);

    // Clear external operation, then verify local click deduplicates synchronously.
    operations = [];
    notifyRequests();
    assertEquals(actions.resumingQueue(target), false);
    const first = actions.resumeQueue(target);
    assertEquals(actions.resumingQueue(target), true);
    const second = actions.resumeQueue(target);
    assertStrictEquals(first, second);
    gate.resolve({ outcome: "resumed" });
    assertEquals(await first, { outcome: "resumed" });
    assertEquals(rpcCalls, 1);
    assertEquals(actions.resumingQueue(target), false);
    syncedTranscript = undefined;
  } finally {
    actions.dispose();
    assertEquals(reqListeners.size, 0);
    assertEquals(sessionListeners.size, 0);
  }
});
