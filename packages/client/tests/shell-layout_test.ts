// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  DEFAULT_PREFS,
  type ShellLayout,
  type ShellLayoutCommits,
} from "@otk/protocol";
import type { ClientIntent } from "../requests.ts";
import { createShellLayout } from "../shell-layout.ts";

const tab = (key: string): ClientIntent => ({ clientID: "tab", key });
const other = (key: string): ClientIntent => ({ clientID: "other", key });
function fixture() {
  let key = 0;
  const sent: {
    patch: Partial<ShellLayout>;
    intent: ClientIntent;
    save: PromiseWithResolvers<unknown>;
  }[] = [];
  const owner = createShellLayout({
    intent: () => tab(String(++key)),
    persist(patch, intent) {
      const save = Promise.withResolvers<unknown>();
      sent.push({ patch, intent, save });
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

Deno.test("D85 shell layout publishes synchronously and serializes persistence", async () => {
  const { owner, sent, receive } = fixture();
  receive({ leftCollapsed: true });
  assertEquals(owner.state.layout.leftCollapsed, true);

  const first = owner.patch({ rightCollapsed: false, rightView: "work" });
  assertEquals(owner.state.layout.rightCollapsed, false);
  assertEquals(owner.state.layout.rightView, "work");
  assertEquals(sent.length, 0);
  await Promise.resolve();
  assertEquals(sent[0].patch, { rightCollapsed: false, rightView: "work" });
  assertEquals(sent[0].intent, tab("1"));

  const second = owner.patch({ rightView: "images" });
  assertEquals(owner.state.layout.rightView, "images");
  await Promise.resolve();
  assertEquals(sent.length, 1);

  const own = { order: 1, request: tab("1") };
  receive({ leftCollapsed: true, rightCollapsed: false, rightView: "work" }, {
    rightCollapsed: own,
    rightView: own,
  });
  assertEquals(owner.state.layout.rightView, "images");
  assertEquals(owner.state.layout.rightCollapsed, false);
  receive({ leftCollapsed: true, rightCollapsed: true, rightView: "" });
  assertEquals(owner.state.layout.rightCollapsed, false);
  assertEquals(owner.state.layout.rightView, "images");

  // The result is not authority, even when it contradicts the accepted echo.
  sent[0].save.resolve(DEFAULT_PREFS);
  await first;
  await Promise.resolve();
  assertEquals(sent[1].patch, { rightView: "images" });
  assertEquals(sent[1].intent, tab("2"));
  receive({ rightCollapsed: false, rightView: "images" }, {
    rightCollapsed: own,
    rightView: { order: 2, request: tab("2") },
  });
  receive({ rightCollapsed: false, rightView: "work" }, {
    rightCollapsed: own,
    rightView: own,
  });
  assertEquals(owner.state.layout.rightView, "images");
  sent[1].save.resolve(DEFAULT_PREFS);
  await second;
  receive({ rightCollapsed: true, rightView: "sessions" }, {
    rightCollapsed: { order: 3, request: other("1") },
    rightView: { order: 3, request: other("1") },
  });
  assertEquals(owner.state.layout.rightCollapsed, true);
  assertEquals(owner.state.layout.rightView, "sessions");
});

Deno.test("D85 shell layout retains rejected intent past unrelated snapshots and older own echoes", async () => {
  const { owner, sent, receive } = fixture();
  const first = owner.patch({ rightView: "work", leftCollapsed: false });
  const second = owner.patch({ rightView: "images", leftCollapsed: true });
  const next = owner.patch({ leftWidth: 300 });
  const rejected = assertRejects(() => second, Error, "save failed");
  await Promise.resolve();
  sent[0].save.resolve(undefined);
  await first;
  await Promise.resolve();

  const intervening = { order: 2, request: other("1") };
  receive({ rightView: "external", rightWidth: 340 }, {
    rightView: intervening,
  });
  assertEquals(owner.state.layout.rightView, "images");
  sent[1].save.reject(new Error("save failed"));
  await rejected;
  assertEquals(owner.state.layout.rightView, "images");

  receive({ rightView: "work" }, {
    leftCollapsed: { order: 1, request: tab("1") },
    rightView: { order: 1, request: tab("1") },
  });
  assertEquals(owner.state.layout.leftCollapsed, true);
  receive({ rightView: "external", discoveredCollapsed: true }, {
    rightView: intervening,
  });
  assertEquals(owner.state.layout.rightView, "images");
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.discoveredCollapsed, true);

  assertEquals(sent[2].patch, { leftWidth: 300 });
  assertEquals(owner.state.layout.leftWidth, 248);
  receive({ rightView: "external", leftWidth: 300 }, {
    // A genuinely later write can repeat the old persisted value.
    rightView: { order: 3, request: other("2") },
  });
  assertEquals(owner.state.layout.rightView, "external");
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.leftWidth, 300);
  sent[2].save.resolve(DEFAULT_PREFS);
  await next;
});

Deno.test("D85 shell layout fences retired epochs and keeps fields independent", async () => {
  const { owner, sent, receive } = fixture();
  receive({ rightView: "work" }, {
    rightView: { order: 20, request: other("1") },
  });
  const save = owner.patch({ rightView: "images" });
  receive({ leftCollapsed: true, rightView: "work" }, {
    leftCollapsed: { order: 1, request: null },
  }, "restarted");
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.rightView, "images");
  receive({ leftCollapsed: false, rightView: "sessions" }, {
    leftCollapsed: { order: 30, request: other("2") },
    rightView: { order: 30, request: other("2") },
  });
  assertEquals(owner.state.layout.leftCollapsed, true);
  assertEquals(owner.state.layout.rightView, "images");
  receive({ leftCollapsed: true, rightView: "images" }, {
    leftCollapsed: { order: 1, request: null },
    rightView: { order: 2, request: tab("1") },
  }, "restarted");
  receive({ leftCollapsed: true, rightView: "sessions" }, {
    leftCollapsed: { order: 1, request: null },
    rightView: { order: 3, request: other("3") },
  }, "restarted");
  assertEquals(owner.state.layout.rightView, "sessions");
  await Promise.resolve();
  sent[0].save.resolve(undefined);
  await save;
});
