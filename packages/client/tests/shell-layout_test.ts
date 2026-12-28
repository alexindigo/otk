// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import {
  DEFAULT_PREFS,
  LAYOUT_SUPERSEDED,
  type LayoutRevision,
  type ShellLayout,
  type ShellLayoutCommits,
  type ShellLayoutContinuity,
} from "@otk/protocol";
import type { ClientIntent, RequestOptions } from "../requests.ts";
import { RequestFailure } from "../failures.ts";
import {
  createShellLayout,
  parseRememberedChromeLayout,
  pickRememberedChromeLayout,
  readRememberedChromeLayout,
  writeRememberedChromeLayout,
} from "../shell-layout.ts";

const tab = (key: string): ClientIntent => ({ clientID: "tab", key });
const other = (key: string): ClientIntent => ({ clientID: "other", key });
function fixture(
  options: Pick<
    Parameters<typeof createShellLayout>[0],
    "storage" | "principal"
  > = {},
  seed = 0,
) {
  let key = seed;
  const sent: {
    patch: Partial<ShellLayout>;
    intent: ClientIntent;
    revision?: LayoutRevision;
    choice?: RequestOptions["choice"];
    save: PromiseWithResolvers<unknown>;
  }[] = [];
  const owner = createShellLayout({
    ...options,
    intent: () => tab(String(++key)),
    persist(patch, intent, revision, choice) {
      const save = Promise.withResolvers<unknown>();
      sent.push({ patch, intent, revision, choice, save });
      return save.promise;
    },
  });
  const receive = (
    layout: Partial<ShellLayout>,
    fields: ShellLayoutCommits["fields"] = {},
    epoch = "first",
    continuity?: ShellLayoutContinuity,
  ) =>
    owner.receive({
      t: "prefs",
      prefs: {
        ...DEFAULT_PREFS,
        shellLayout: { ...DEFAULT_PREFS.shellLayout, ...layout },
      },
      layoutCommits: { epoch, fields, continuity },
    });
  return { owner, sent, receive };
}

const continuity = (
  rightView: ShellLayoutContinuity["rightView"] = null,
): ShellLayoutContinuity => ({
  leftCollapsed: null,
  rightCollapsed: null,
  rightView,
});

const superseded = () =>
  new RequestFailure({
    code: LAYOUT_SUPERSEDED,
    diagnosticID: "superseded",
    retry: "none",
  });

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
  assertEquals(owner.state.layout.leftWidth, 216);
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

for (const queued of [false, true]) {
  Deno.test(`D85 restart rebases the shown panel with a fresh guarded intent (queued=${queued})`, async () => {
    const { owner, sent, receive } = fixture();
    const initial = { rightView: "sessions" };
    receive(initial, {}, "first", continuity());
    const first = owner.patch({ rightView: "images" });
    await Promise.resolve();
    sent[0].choice?.dispatched({ window: "old-window" });
    const last = queued ? owner.patch({ rightView: "work" }) : first;
    const visible = queued ? "work" : "images";
    let settled = false;
    void last.then(() => settled = true);
    receive(initial, {}, "restarted", continuity());
    assertEquals(owner.state.layout.rightView, visible);
    assertEquals(sent[0].choice?.isCurrent?.(), false);
    assertEquals(sent.length, 1);
    await Promise.resolve();
    assertEquals(sent.length, 2);
    assertEquals(sent[1].patch, { rightView: visible });
    assertEquals(sent[1].revision, { epoch: "restarted", order: 0 });
    assertEquals(sent[1].intent, tab(queued ? "3" : "2"));
    assertEquals(sent[1].choice?.admission, undefined);
    if (queued) await first;

    // Rejection from the old pair cannot clear the new one. Rejection from the
    // new pair cannot publish an earlier snapshot while the competitor is held.
    sent[0].save.reject(superseded());
    await Promise.resolve();
    assertEquals(owner.state.layout.rightView, visible);
    assertEquals(settled, false);
    assertEquals(sent[1].choice?.isCurrent?.(), true);
    sent[1].save.reject(superseded());
    await Promise.resolve();
    receive(initial, {}, "restarted", continuity());
    assertEquals(owner.state.layout.rightView, visible);
    assertEquals(settled, false);
    const competitor = other("2");
    receive(
      { rightView: "timeline" },
      {
        rightView: { order: 1, request: competitor },
      },
      "restarted",
      continuity({ token: "newer", request: competitor }),
    );
    await last;
    assertEquals(owner.state.layout.rightView, "timeline");
    assertEquals(sent.length, 2);
  });
}

for (
  const [saved, current, principal] of [
    ["timeline", continuity({ token: "newer", request: other("2") }), "user"],
    ["sessions", continuity({ token: "newer", request: other("2") }), "user"],
    ["timeline", continuity(), "user"], // An older binary did not stamp its write.
    ["sessions", undefined, "user"],
    ["sessions", continuity(), "different-user"],
  ] as const
) {
  Deno.test(`D85 restart adopts saved ${saved} (${current?.rightView?.token ?? (current ? "null" : "unknown")}, ${principal}) without another save`, async () => {
    let user: string = "user";
    const { owner, sent, receive } = fixture({ principal: () => user });
    receive({ rightView: "sessions" }, {}, "first", continuity());
    const save = owner.patch({ rightView: "images" });
    await Promise.resolve();
    user = principal;
    receive({ rightView: saved }, {}, "restarted", current);
    await save;
    assertEquals(owner.state.layout.rightView, saved);
    assertEquals(sent.length, 1);
    sent[0].save.reject(superseded());
  });
}

Deno.test("D85 restart recognizes the exact committed flight after a lost ack and advances queued custody", async () => {
  const data = new Map<string, string>();
  const storage = {
    key: "layout",
    area: {
      get length() {
        return data.size;
      },
      key: (index: number) => [...data.keys()][index] ?? null,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
      clear: () => data.clear(),
    },
    diagnostic(cause: unknown) {
      throw cause;
    },
  };
  const before = fixture({ storage });
  before.receive({ rightView: "sessions" }, {}, "first", continuity());
  void before.owner.patch({ rightView: "images" });
  void before.owner.patch({ rightView: "work" });
  await Promise.resolve();
  const [, old, queued] = JSON.parse(data.get("layout")!)[0];
  assertEquals(old.base, { token: null, value: "sessions" });
  assertEquals(queued.base, old.base);

  // The key alone does not identify the commit. This is the exact old client.
  const committed = { token: "saved", request: tab("1") };
  const after = fixture({ storage }, 2);
  after.receive(
    { rightView: "images" },
    {},
    "restarted",
    continuity(committed),
  );
  assertEquals(after.owner.state.layout.rightView, "work");
  await Promise.resolve();
  assertEquals(
    after.sent.map(({ intent, revision, patch }) => ({
      intent,
      revision,
      patch,
    })),
    [{
      intent: tab("2"),
      revision: { epoch: "restarted", order: 0 },
      patch: { rightView: "work" },
    }],
  );
  const [, advanced] = JSON.parse(data.get("layout")!)[0];
  assertEquals(advanced.base, { token: "saved", value: "images" });
  after.receive({ rightView: "images" }, {}, "third", continuity(committed));
  await Promise.resolve();
  assertEquals(after.sent[1].intent, tab("3"));
  assertEquals(after.sent[1].revision, { epoch: "third", order: 0 });
  after.receive(
    { rightView: "work" },
    {
      rightView: { order: 1, request: tab("3") },
    },
    "third",
    continuity({ token: "done", request: tab("3") }),
  );
  assertEquals(data.has("layout"), false);
  after.sent[0].save.reject(superseded());
  after.sent[1].save.resolve(DEFAULT_PREFS);
});

Deno.test("D85 direct peers without commit projections settle by result", async () => {
  const { owner, sent } = fixture();
  owner.receive({ t: "prefs", prefs: DEFAULT_PREFS });
  const save = owner.patch({ rightView: "images" });
  await Promise.resolve();
  assertEquals(sent[0].revision, undefined);
  sent[0].save.resolve(DEFAULT_PREFS);
  await save;
  assertEquals(owner.state.layout.rightView, "images");
});

Deno.test("remembered chrome layout parses valid fields and falls back on bad or missing data", () => {
  assertEquals(parseRememberedChromeLayout(null), {});
  assertEquals(parseRememberedChromeLayout("not-json"), {});
  assertEquals(parseRememberedChromeLayout("[]"), {});
  assertEquals(
    parseRememberedChromeLayout(JSON.stringify({
      leftWidth: 340,
      leftCollapsed: true,
      rightCollapsed: false,
      rightWidth: 420,
      extra: "ignored",
    })),
    {
      leftWidth: 340,
      leftCollapsed: true,
      rightCollapsed: false,
      rightWidth: 420,
    },
  );
  assertEquals(
    parseRememberedChromeLayout(JSON.stringify({
      leftWidth: 999,
      leftCollapsed: "yes",
      rightCollapsed: false,
      rightWidth: 50,
    })),
    { rightCollapsed: false },
  );
  assertEquals(
    pickRememberedChromeLayout({
      ...DEFAULT_PREFS.shellLayout,
      leftWidth: 320,
      leftCollapsed: true,
      rightCollapsed: false,
      rightWidth: 400,
    }),
    {
      leftWidth: 320,
      leftCollapsed: true,
      rightCollapsed: false,
      rightWidth: 400,
    },
  );
});

Deno.test("createShellLayout starts from remembered chrome per server without booting early and lets server win", async () => {
  const data = new Map<string, string>();
  const area: Storage = {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
    clear: () => data.clear(),
  };
  const chromeA = { key: "otk.shell-layout.v1:http://a", area };
  const chromeB = { key: "otk.shell-layout.v1:http://b", area };

  // First visit without memory starts at default.
  const first = fixture({
    storage: {
      key: "pending-a",
      area,
      chrome: chromeA,
      diagnostic(cause) {
        throw cause;
      },
    },
  });
  assertEquals(
    first.owner.state.layout.leftWidth,
    DEFAULT_PREFS.shellLayout.leftWidth,
  );
  assertEquals(
    first.owner.state.layout.leftCollapsed,
    DEFAULT_PREFS.shellLayout.leftCollapsed,
  );

  // Accepting prefs writes chrome geometry for server A only.
  first.receive({
    leftWidth: 360,
    leftCollapsed: false,
    rightCollapsed: false,
    rightWidth: 440,
  });
  assertEquals(readRememberedChromeLayout(chromeA), {
    leftWidth: 360,
    leftCollapsed: false,
    rightCollapsed: false,
    rightWidth: 440,
  });
  assertEquals(readRememberedChromeLayout(chromeB), {});

  // Reloading server A starts with 360 immediately, before prefs arrives,
  // and does not mark booted (patching before receive does not pump yet).
  const reloaded = fixture({
    storage: {
      key: "pending-a",
      area,
      chrome: chromeA,
      diagnostic(cause) {
        throw cause;
      },
    },
  });
  assertEquals(reloaded.owner.state.layout.leftWidth, 360);
  assertEquals(reloaded.owner.state.layout.rightWidth, 440);
  assertEquals(reloaded.owner.state.layout.rightCollapsed, false);
  const early = reloaded.owner.patch({ rightCollapsed: true });
  await Promise.resolve();
  assertEquals(reloaded.sent.length, 0);

  // Server value wins when prefs arrives and updates remembered chrome.
  reloaded.receive({
    leftWidth: 280,
    leftCollapsed: true,
    rightCollapsed: true,
    rightWidth: 320,
  });
  assertEquals(reloaded.owner.state.layout.leftWidth, 280);
  assertEquals(reloaded.owner.state.layout.leftCollapsed, true);
  assertEquals(readRememberedChromeLayout(chromeA).leftWidth, 280);

  // Writing to a throwing storage never throws.
  const brokenArea: Storage = {
    length: 0,
    key: () => null,
    getItem: () => {
      throw new Error("quota");
    },
    setItem: () => {
      throw new Error("quota");
    },
    removeItem: () => {},
    clear: () => {},
  };
  assertEquals(readRememberedChromeLayout({ key: "k", area: brokenArea }), {});
  writeRememberedChromeLayout(
    { key: "k", area: brokenArea },
    DEFAULT_PREFS.shellLayout,
  );
  await Promise.resolve();
  reloaded.sent[0]?.save.resolve(DEFAULT_PREFS);
  reloaded.receive({
    leftWidth: 280,
    leftCollapsed: true,
    rightCollapsed: true,
    rightWidth: 320,
  }, {
    rightCollapsed: { order: 1, request: tab("1") },
  });
  await early;
});
