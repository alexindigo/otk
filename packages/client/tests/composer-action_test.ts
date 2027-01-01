// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptPart } from "@otk/protocol";
import { assertEquals } from "@std/assert";
import { retainedActionConnectionFeedback } from "../failures.ts";
import * as primary from "../primary-action.ts";
import { ManualClock } from "../../../tests/support/manual-clock.ts";

const ready = {
  active: true,
  suspended: false,
  connected: true,
  supported: true,
  stopSupported: true,
  content: true,
  chips: [],
  unstarted: 0,
  running: false,
  sending: false,
};

Deno.test("composer forwards recall-first only for explicitly selected activations", async () => {
  const modes: unknown[] = [];
  const owner = primary.createComposerAction({
    facts: () => ({ ...ready, running: true }),
    draft: () => "draft",
    prepare: () => Promise.resolve(),
    send: () => Promise.resolve(),
    stop: (mode) => {
      modes.push(mode);
      return Promise.resolve();
    },
    refuse: () => {},
    begin: () => {},
  });
  await owner.activate("interrupt", { stopMode: "recall-first" });
  await owner.activate("interrupt");
  assertEquals(modes, ["recall-first", undefined]);
});

function timingFixture(clock: ManualClock) {
  const sent: string[] = [];
  const prepared: string[] = [];
  const options = {
    clock,
    facts: () => ready,
    draft: () => "draft",
    prepare: () => {
      prepared.push("draft");
      return Promise.resolve();
    },
    send: (draft: string) => {
      sent.push(draft);
      return Promise.resolve();
    },
    stop: () => Promise.resolve(),
    refuse: () => {},
    begin: () => {},
  };
  return { owner: primary.createComposerAction(options), sent, prepared };
}

Deno.test("an editable draft alone cannot invoke Steer", async () => {
  const { owner, sent, prepared } = timingFixture(new ManualClock());
  await owner.activate("steer");
  assertEquals(prepared, []);
  assertEquals(sent, []);
});

Deno.test("composerSubmitMode follows the D68 Stop lifetime", () => {
  const idle = { unstarted: 0, running: false };
  assertEquals(primary.composerSubmitMode(idle, false), "send");
  for (
    const active of [{ ...idle, unstarted: 1 }, { ...idle, running: true }]
  ) {
    assertEquals(primary.composerSubmitMode(active, false), "stop");
    assertEquals(primary.composerSubmitMode(active, true), "send");
  }
  assertEquals(
    primary.composerSubmitMode({ ...idle, stopping: true }, true),
    "stop",
  );
});

Deno.test("the composer action projects retained progress on both faces without changing admission", () => {
  let content = true;
  let connected = true;
  let progress: string | undefined;
  const owner = primary.createComposerAction({
    facts: () => ({ ...ready, running: true, content, connected }),
    progress: () => progress,
    draft: () => "draft",
    prepare: () => Promise.resolve(),
    send: () => Promise.resolve(),
    stop: () => Promise.resolve(),
    refuse: () => {},
    begin: () => {},
  });
  assertEquals(owner.state.pending, false);
  progress = "Sending response";
  assertEquals(owner.state.mode, "send");
  assertEquals(owner.state.pending, true);
  assertEquals(owner.state.progress, progress);
  assertEquals(owner.state.available, true);

  connected = false;
  progress = "Reconnecting. Your pending action is kept.";
  assertEquals(owner.state.pending, true);
  assertEquals(owner.state.progress, progress);
  // A1 (2.320): normal prompts remain admittable into the durable Prompt Ledger
  // while reconnecting; only Stop stays gated on live connection.
  assertEquals(owner.state.reason, undefined);
  assertEquals(owner.state.available, true);

  content = false;
  assertEquals(owner.state.mode, "stop");
  assertEquals(owner.state.pending, true);
  assertEquals(owner.state.progress, progress);
  assertEquals(owner.state.reason, "Reconnect to stop");
  assertEquals(owner.state.available, false);

  connected = true;
  progress = undefined;
  assertEquals(owner.state.pending, false);
  assertEquals(owner.state.progress, undefined);
  assertEquals(owner.state.available, true);
});

Deno.test("an in-flight send describes its retained action when the connection drops", async () => {
  const receipt = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  let connected = true;
  const owner = primary.createComposerAction({
    facts: () => ({ ...ready, connected }),
    draft: () => "draft",
    prepare: () => Promise.resolve(),
    send: () => {
      delivered.resolve();
      return receipt.promise;
    },
    stop: () => Promise.resolve(),
    refuse: () => {},
    begin: () => {},
  });
  const submitted = owner.activate("button");
  await delivered.promise;
  connected = false;
  assertEquals(owner.state.pending, true);
  assertEquals(owner.state.progress, retainedActionConnectionFeedback().text);
  assertEquals(
    retainedActionConnectionFeedback(true).text,
    "OTK was updated. Your pending action is kept.",
  );
  receipt.resolve();
  await submitted;
  assertEquals(owner.state.pending, false);
  assertEquals(owner.state.progress, undefined);
});

const uploadedImage = {
  kind: "file",
  source: "upload",
  name: "image.png",
  mime: "image/png",
  dataBase64: "AA==",
} as const;
const restoredImage = {
  kind: "file",
  source: "history",
  name: "image.png",
  mime: "image/png",
  size: 1,
  messageID: "message",
  partID: "part",
} as const;

function busyComposer(
  initialParts: readonly PromptPart[],
  prepare = () => Promise.resolve(),
) {
  let parts = initialParts;
  const sent: string[] = [], refused: string[] = [];
  const owner = primary.createComposerAction({
    draft: () => parts,
    facts: (parts) => ({
      ...ready,
      running: true,
      chips: parts.map((part) => ({ part, pending: false })),
    }),
    delivery: () => ({
      target: { sidecarId: "local", sessionID: "opcv2-ses_send" },
      queueHint: "Queues after current work",
      steer: {
        visible: true,
        available: true,
        label: "Steer",
        tooltip: "Steers at the next model step",
      },
    }),
    prepare,
    send: (_draft, _activation, delivery) => {
      sent.push(delivery);
      return Promise.resolve();
    },
    stop: () => Promise.resolve(),
    refuse: (reason) => refused.push(reason),
    begin: () => {},
  });
  return {
    owner,
    sent,
    refused,
    replace: (next: readonly PromptPart[]) => parts = next,
  };
}

for (
  const [draft, parts, expected, hint] of [
    ["plain text", [], "queue", "queued until the reply finishes"],
    ["upload", [uploadedImage], "queue", "queued until the reply finishes"],
    ["history", [restoredImage], "queue", "queued until the reply finishes"],
  ] as const
) {
  Deno.test(`busy pointer Send agrees with its help: ${draft}`, async () => {
    const { owner, sent } = busyComposer(parts);
    assertEquals(owner.state.available, true);
    const help = owner.state.sendHint;
    await owner.activate("button");
    assertEquals(sent, [expected]);
    assertEquals(help, `Send - ${hint}`);
  });
}

for (const source of ["button", "steer"] as const) {
  Deno.test(`busy ${source} rechecks image attachments after preparation`, async () => {
    const preparation = Promise.withResolvers<void>();
    const { owner, sent, refused, replace } = busyComposer(
      [],
      () => preparation.promise,
    );
    const attempt = owner.activate(source);
    replace([uploadedImage]);
    preparation.resolve();
    await attempt;
    assertEquals(sent, source === "button" ? ["queue"] : []);
    const steer = owner.verdict("steer");
    assertEquals(steer.available, false);
    assertEquals(refused, source === "button" ? [] : [steer.reason]);
  });
}

Deno.test("bare Enter prepares and sends only after 250 ms", async () => {
  const clock = new ManualClock();
  const { owner, sent, prepared } = timingFixture(clock);
  const attempt = owner.activate("enter");
  clock.advanceTo(249);
  assertEquals(prepared, []);
  assertEquals(sent, []);
  clock.advanceTo(250);
  await attempt;
  assertEquals(sent, ["draft"]);
});

Deno.test("apostrophe suppresses Enter at 500 ms, but not at 800 ms", async () => {
  const clock = new ManualClock();
  const { owner, sent, prepared } = timingFixture(clock);
  owner.input("compose's result");
  clock.advanceTo(500);
  await owner.activate("enter");
  assertEquals(clock.pending, 0);
  assertEquals(prepared, []);
  clock.advanceTo(800);
  const attempt = owner.activate("enter");
  clock.advanceTo(1049);
  assertEquals(prepared, []);
  clock.advanceTo(1050);
  await attempt;
  assertEquals(sent, ["draft"]);
});

for (const cause of ["apostrophe", "other edit", "invalidation"] as const) {
  Deno.test(`pending Enter is cancelled by ${cause}`, async () => {
    const clock = new ManualClock();
    const { owner, sent, prepared } = timingFixture(clock);
    const attempt = owner.activate("enter");
    clock.advanceTo(100);
    if (cause === "invalidation") owner.cancelEnter();
    else owner.input(cause === "apostrophe" ? "'" : "x");
    clock.advanceTo(250);
    await attempt;
    assertEquals(prepared, []);
    assertEquals(sent, []);
    assertEquals(clock.pending, 0);
  });
}

for (const source of ["button", "shortcut"] as const) {
  Deno.test(`${source} sends immediately despite a recent apostrophe`, async () => {
    const clock = new ManualClock();
    const { owner, sent, prepared } = timingFixture(clock);
    owner.input("'");
    await owner.activate(source);
    assertEquals(prepared, ["draft"]);
    assertEquals(sent, ["draft"]);
    assertEquals(clock.now(), 0);
  });
}

Deno.test("the Send button supersedes a waiting Enter without a duplicate", async () => {
  const clock = new ManualClock();
  const { owner, sent, prepared } = timingFixture(clock);
  const attempt = owner.activate("enter");
  await owner.activate("button");
  await attempt;
  assertEquals(prepared, ["draft"]);
  assertEquals(sent, ["draft"]);
  assertEquals(clock.now(), 0);
});

for (
  const [name, facts, buttonKind, enterKind, reason] of [
    ["idle draft", {}, "send", "send", undefined],
    ["running", { running: true }, "send", "send", undefined],
    ["queued", { unstarted: 1 }, "send", "send", undefined],
    ["chips only", { chips: [{}] }, "send", "send", undefined],
    ["blank", { content: false }, "none", "none", "Write a message"],
    [
      "blank during run",
      { content: false, running: true },
      "none",
      "none",
      "Write a message",
    ],
    [
      "blank while waiting",
      { content: false, unstarted: 1 },
      "none",
      "none",
      "Write a message",
    ],
    [
      "blank while stopping",
      { content: false, stopping: true },
      "none",
      "none",
      "Write a message",
    ],
    ["new draft after Stop", { stopping: true }, "send", "send", undefined],
    [
      "previous Send",
      { sending: true },
      "send",
      "send",
      "Previous message still sending",
    ],
    [
      "disconnected normal prompt admits via Prompt Ledger",
      { connected: false },
      "send",
      "send",
      undefined,
    ],
    [
      "disconnected shell mode stays gated",
      { connected: false, normal: false },
      "send",
      "send",
      "Reconnecting - message kept",
    ],
    [
      "disconnected non-ledger send stays gated",
      { connected: false, ledgerAdmittable: false },
      "send",
      "send",
      "Reconnecting - message kept",
    ],
    [
      "takeover",
      { suspended: true },
      "send",
      "send",
      "Answer the pending request first",
    ],
    [
      "inactive",
      { active: false },
      "send",
      "send",
      "Composer is no longer active",
    ],
    [
      "unsupported",
      { supported: false },
      "send",
      "send",
      "Sending is not supported here",
    ],
    [
      "draft adapter refuses the retained input",
      { sendingUnavailable: "The selected adapter does not accept images." },
      "send",
      "send",
      "The selected adapter does not accept images.",
    ],
    [
      "reading chips",
      { chips: [{ pending: true }] },
      "send",
      "send",
      "Waiting for attachment",
    ],
    [
      "failed chip",
      { chips: [{ error: true }] },
      "send",
      "send",
      "Remove or retry the failed attachment",
    ],
  ] as const
) {
  Deno.test(`composer action: ${name}`, () => {
    const action = (source: "button" | "enter") =>
      primary.composerAction({ ...ready, ...facts }, source);
    assertEquals(action("button").kind, buttonKind);
    assertEquals(action("button").available, reason === undefined);
    assertEquals(action("button").reason, reason);
    assertEquals(action("enter").kind, enterKind);
    assertEquals(action("enter"), action("button"));
  });
}

for (const source of ["enter", "button"] as const) {
  for (
    const [name, change, reason] of [
      [
        "disconnect non-ledger",
        { connected: false, ledgerAdmittable: false },
        "Reconnecting - message kept",
      ],
      ["switch", { active: false }, "Composer is no longer active"],
      ["takeover", { suspended: true }, "Answer the pending request first"],
      ["empty", { content: false, running: true }, "Write a message"],
    ] as const
  ) {
    Deno.test(`${source} revalidates after preparation: ${name}`, async () => {
      const clock = new ManualClock();
      const prepare = Promise.withResolvers<void>();
      let facts = { ...ready };
      const effects: string[] = [];
      const owner = primary.createComposerAction({
        clock,
        facts: () => facts,
        draft: () => "retained draft",
        prepare: () => prepare.promise,
        send: () => {
          effects.push("send");
          return Promise.resolve();
        },
        stop: () => {
          effects.push("stop");
          return Promise.resolve();
        },
        refuse: (reason, origin, recheckAs) =>
          effects.push(`${origin}/${recheckAs}: ${reason}`),
        begin: () => {},
      });
      const attempt = owner.activate(source);
      if (source === "enter") {
        clock.runNext();
        await Promise.resolve();
      }
      assertEquals(owner.state.sending, true);
      facts = { ...facts, ...change };
      prepare.resolve();
      await attempt;
      assertEquals(effects, [`${source}/enter: ${reason}`]);
      assertEquals(owner.state.sending, false);
    });
  }

  Deno.test(`${source} sends once, rejects a second draft, and preserves explicit local commands`, async () => {
    const clock = new ManualClock();
    const ack = Promise.withResolvers<void>();
    const called = Promise.withResolvers<void>();
    const notices: string[] = [], payloads: string[] = [];
    let commands = 0, stops = 0;
    let draft = "first message";
    // The send port's receipts: the ledger's answer for each admitted Send.
    const receipts: string[] = [];
    const owner = primary.createComposerAction({
      clock,
      facts: (draft) => ({ ...ready, content: !!draft, running: true }),
      draft: () => draft,
      local: (draft) =>
        draft === "/local"
          ? () => {
            commands++;
            return Promise.resolve();
          }
          : undefined,
      prepare: () => Promise.resolve(),
      send: async (captured) => {
        payloads.push(captured);
        called.resolve();
        await ack.promise;
        receipts.push("waiting");
      },
      stop: () => {
        stops++;
        return Promise.resolve();
      },
      refuse: (reason) => notices.push(reason),
      begin: () => {},
    });
    const activate = () => {
      const result = owner.activate(source);
      if (clock.pending) clock.runNext();
      return result;
    };
    try {
      const first = activate();
      await called.promise;
      draft = "second message";
      await activate();
      assertEquals(notices, ["Previous message still sending"]);
      assertEquals(draft, "second message");
      draft = "/local";
      await activate();
      assertEquals(commands, 1);
      assertEquals(owner.state.sending, true);
      assertEquals(payloads, ["first message"]);
      draft = "";
      assertEquals(owner.state.label, "Stop");
      assertEquals(owner.state.available, true);
      assertEquals(owner.state.pending, true);
      await owner.activate("enter");
      await owner.activate("button");
      assertEquals(stops, 0);
      await owner.activate("interrupt");
      assertEquals(stops, 1);
      ack.resolve();
      await first;
      assertEquals(owner.state.label, "Stop");
      assertEquals(owner.state.pending, false);
      assertEquals(receipts, ["waiting"]);
      draft = "second message";
      assertEquals(owner.state.available, true);
      assertEquals(owner.state.reason, undefined);
      assertEquals(payloads, ["first message"]);
    } finally {
      ack.resolve();
    }
  });
}
