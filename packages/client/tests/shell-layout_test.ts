// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  DEFAULT_PREFS,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type ShellLayout,
  type ShellLayoutCommits,
} from "@otk/protocol";
import type { ClientIntent } from "../requests.ts";
import { RequestFailure } from "../failures.ts";
import { createShellLayout } from "../shell-layout.ts";

const tab = (key: string): ClientIntent => ({ clientID: "tab", key });
const other = (key: string): ClientIntent => ({ clientID: "other", key });
function fixture() {
  let key = 0;
  const sent: {
    patch: Partial<ShellLayout>;
    intent: ClientIntent;
    revision?: LayoutRevision;
    save: PromiseWithResolvers<unknown>;
  }[] = [];
  const owner = createShellLayout({
    intent: () => tab(String(++key)),
    persist(patch, intent, revision) {
      const save = Promise.withResolvers<unknown>();
      sent.push({ patch, intent, revision, save });
      return save.promise;
    },
  });
  const receive = (
    layout: Partial<ShellLayout>,
    fields: ShellLayoutCommits["fields"] = {},
    epoch = "first",
  ) =>
    owner.receive({
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: { ...DEFAULT_PREFS.shellLayout, ...layout },
      },
      layoutCommits: { epoch, fields },
    });
  return { owner, sent, receive };
}

Deno.test("D85 shell layout publishes both fields together and saves independently", async () => {
  const { owner, sent, receive } = fixture();
  receive({ leftCollapsed: true });
  assertEquals(owner.state.layout.leftCollapsed, true);

  const published: Partial<ShellLayout>[] = [];
  const first = owner.patch(
    { rightCollapsed: false, rightView: "work" },
    function recordPublication() {
      const { rightCollapsed, rightView } = owner.state.layout;
      published.push({ rightCollapsed, rightView });
    },
  );
  assertEquals(published, [{ rightCollapsed: false, rightView: "work" }]);
  assertEquals(owner.state.layout.rightCollapsed, false);
  assertEquals(owner.state.layout.rightView, "work");
  assertEquals(sent.length, 0);
  await Promise.resolve();
  assertEquals(sent.map(({ patch }) => patch), [{ rightCollapsed: false }, {
    rightView: "work",
  }]);
  assertEquals(sent[0].intent, tab("1"));
  assertEquals(sent[1].intent, tab("2"));
  assertEquals(sent.map(({ revision }) => revision), [
    { epoch: "first", order: 0 },
    { epoch: "first", order: 0 },
  ]);

  receive(
    { leftCollapsed: true, rightCollapsed: false, rightView: "sessions" },
    {
      rightCollapsed: { order: 2, request: tab("1") },
      rightView: { order: 1, request: other("1") },
    },
  );
  sent[0].save.resolve(DEFAULT_PREFS);
  sent[1].save.reject(
    new RequestFailure({
      code: LAYOUT_SUPERSEDED,
      diagnosticID: "superseded",
      retry: "none",
    }),
  );
  await first;
  assertEquals(published, [{ rightCollapsed: false, rightView: "work" }]);
  assertEquals(owner.state.layout.rightView, "sessions");
  assertEquals(owner.state.layout.rightCollapsed, false);
  receive({ leftCollapsed: true, rightCollapsed: true, rightView: "" });
  assertEquals(owner.state.layout.rightCollapsed, false);
  assertEquals(owner.state.layout.rightView, "sessions");
  receive({ rightCollapsed: true, rightView: "images" }, {
    rightCollapsed: { order: 3, request: other("1") },
    rightView: { order: 3, request: other("1") },
  });
  assertEquals(owner.state.layout.rightCollapsed, true);
  assertEquals(owner.state.layout.rightView, "images");
});

for (const choices of [["work", "images"], ["work", "terminal", "images"]]) {
  Deno.test(`D85 ${choices.length} rapid choices send only the first and last`, async () => {
    const { owner, sent, receive } = fixture();
    receive({ rightView: "sessions" });
    const pending = choices.map((rightView) => owner.patch({ rightView }));
    assertEquals(owner.state.layout.rightView, "images");
    await Promise.resolve();
    assertEquals(sent.map(({ patch }) => patch), [{ rightView: "work" }]);
    sent[0].save.resolve(DEFAULT_PREFS);
    await Promise.resolve();
    assertEquals(sent.length, 1);
    receive({ rightView: "work" }, {
      rightView: { order: 4, request: tab("1") },
    });
    await Promise.resolve();
    assertEquals(sent.map(({ patch }) => patch), [{ rightView: "work" }, {
      rightView: "images",
    }]);
    assertEquals(sent[1].revision, { epoch: "first", order: 4 });
    assertEquals(sent[1].intent, tab(String(choices.length)));
    assertEquals(owner.state.layout.rightView, "images");
    receive({ rightView: "images" }, {
      rightView: { order: 5, request: sent[1].intent },
    });
    sent[1].save.resolve(DEFAULT_PREFS);
    await Promise.all(pending);
    receive({ rightView: "work" }, {
      rightView: { order: 4, request: tab("1") },
    });
    assertEquals(owner.state.layout.rightView, "images");
  });
}

Deno.test("D85 shell layout retains rejected intent past unrelated snapshots", async () => {
  const { owner, sent, receive } = fixture();
  receive({ rightView: "sessions" }, {
    rightView: { order: 2, request: other("1") },
  });
  const first = owner.patch({ rightView: "images" });
  const rejected = assertRejects(() => first, Error, "save failed");
  await Promise.resolve();
  sent[0].save.reject(new Error("save failed"));
  await rejected;
  assertEquals(owner.state.layout.rightView, "images");

  receive({ rightView: "work" }, {
    rightView: { order: 1, request: tab("1") },
  });
  receive({ rightView: "external", discoveredCollapsed: true }, {
    rightView: { order: 2, request: other("1") },
  });
  assertEquals(owner.state.layout.rightView, "images");
  assertEquals(owner.state.layout.discoveredCollapsed, true);

  const next = owner.patch({ leftWidth: 300 });
  await Promise.resolve();
  assertEquals(sent[1].patch, { leftWidth: 300 });
  assertEquals(owner.state.layout.leftWidth, 248);
  receive({ rightView: "external", leftWidth: 300 }, {
    // A genuinely later write can repeat the old persisted value.
    rightView: { order: 3, request: other("2") },
  });
  assertEquals(owner.state.layout.rightView, "external");
  assertEquals(owner.state.layout.leftWidth, 300);
  sent[1].save.resolve(DEFAULT_PREFS);
  await next;
});

Deno.test("D85 shell layout fences retired epochs without using their old orders", async () => {
  const { owner, receive } = fixture();
  receive({ rightView: "work" }, {
    rightView: { order: 20, request: other("1") },
  });
  const save = owner.patch({ rightView: "images" });
  receive({ leftCollapsed: true, rightView: "work" }, {
    leftCollapsed: { order: 1, request: null },
  }, "restarted");
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.rightView, "work");
  receive({ leftCollapsed: false, rightView: "sessions" }, {
    leftCollapsed: { order: 30, request: other("2") },
    rightView: { order: 30, request: other("2") },
  });
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.rightView, "work");
  receive({ leftCollapsed: true, rightView: "images" }, {
    leftCollapsed: { order: 1, request: null },
    rightView: { order: 2, request: tab("1") },
  }, "restarted");
  receive({ leftCollapsed: true, rightView: "sessions" }, {
    leftCollapsed: { order: 1, request: null },
    rightView: { order: 3, request: other("3") },
  }, "restarted");
  assertEquals(owner.state.layout.rightView, "sessions");
  await save;
});
