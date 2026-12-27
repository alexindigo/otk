// SPDX-License-Identifier: LGPL-3.0-only
import { test } from "../support/resources.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { DEFAULT_PREFS, type Preferences } from "@otk/protocol";
import { FakeLlm } from "../support/fake-llm.ts";
import { selectedNative } from "../support/native-testing.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";
import { OtkDb, prefsMigrations } from "@otk/store";

test("old server text size seeds the page but is no longer a preference", async () => {
  const fake = new FakeLlm(), oc = await selectedNative(fake);
  const server = await SidecarTest.start(oc, {}, {
    async beforeStart(statePath) {
      const db = new OtkDb(statePath, [prefsMigrations], { busyms: 5000 });
      try {
        db.connection.prepare(
          "INSERT INTO prefs(key, value, updated) VALUES (?, ?, ?)",
        ).run("textSize", '"125"', 1);
      } finally {
        await db.close();
      }
    },
  });
  const client = new WsClient(server.url);
  try {
    const html = await (await fetch(server.url)).text();
    const bootstrap = /id="otk-bootstrap">([^<]+)/.exec(html);
    assertEquals(JSON.parse(bootstrap![1]).legacyTextSize, "125");
    await client.connect();
    assertEquals(
      Object.hasOwn(await client.rpc<Preferences>("prefs.get", {}), "textSize"),
      false,
    );
    await assertRejects(() =>
      client.rpc("prefs.set", { key: "textSize", value: "150" })
    );
    await client.rpc("prefs.set", { key: "thinking", value: "show" });
    assertEquals(
      Object.hasOwn(await client.rpc<Preferences>("prefs.get", {}), "textSize"),
      false,
    );
  } finally {
    await client.close();
    await server.stop();
    await oc.stop();
    await fake.stop();
  }
});

test("existing stored disclosures survive startup and accept unguarded saves", async () => {
  const fake = new FakeLlm(), oc = await selectedNative(fake);
  const stored: Preferences["shellLayout"] = {
    ...DEFAULT_PREFS.shellLayout,
    discoveredCollapsed: true,
    projectCollapsed: {
      '["local","/stored"]': true,
      '["local","/open"]': false,
    },
    treeCollapsed: {
      '["local","task","stored"]': true,
      '["local","ungrouped","stored"]': true,
      '["local","session","opcv2-stored"]': true,
    },
  };
  const server = await SidecarTest.start(oc, {}, {
    async beforeStart(statePath) {
      const db = new OtkDb(statePath, [prefsMigrations], { busyms: 5000 });
      try {
        db.connection.prepare(
          "INSERT INTO prefs(key, value, updated) VALUES (?, ?, ?)",
        ).run("shellLayout", JSON.stringify(stored), 1);
      } finally {
        await db.close();
      }
    },
  });
  const client = new WsClient(server.url);
  try {
    await client.connect();
    assertEquals(
      (await client.rpc<Preferences>("prefs.get", {})).shellLayout,
      stored,
    );
    await client.rpc("layout.project", {
      sidecarId: "local",
      directory: "/stored",
      collapsed: false,
    });
    await client.rpc("layout.tree", {
      sidecarId: "local",
      kind: "task",
      id: "stored",
      collapsed: false,
    });
    await client.rpc("layout.patch", { discoveredCollapsed: false });
    const next = (await client.rpc<Preferences>("prefs.get", {})).shellLayout;
    assertEquals(next.discoveredCollapsed, false);
    assertEquals(next.projectCollapsed, {
      '["local","/stored"]': false,
      '["local","/open"]': false,
    });
    assertEquals(next.treeCollapsed, {
      '["local","ungrouped","stored"]': true,
      '["local","session","opcv2-stored"]': true,
    });
  } finally {
    await client.close();
    await server.stop();
    await oc.stop();
    await fake.stop();
  }
});

test("layout.tree merges collapse intents and deletes expanded keys", async () => {
  const fake = new FakeLlm(), oc = await selectedNative(fake);
  const server = await SidecarTest.start(oc);
  const a = new WsClient(server.url), b = new WsClient(server.url);
  try {
    await Promise.all([a.connect(), b.connect()]);
    const task = { sidecarId: "local", kind: "task", id: "shared" };
    const session = { ...task, kind: "session" };
    const saved = async (client: WsClient) =>
      (await client.rpc<Preferences>("prefs.get", {})).shellLayout
        .treeCollapsed;
    await Promise.all([
      a.rpc("layout.tree", { ...task, collapsed: true }),
      b.rpc("layout.tree", { ...session, collapsed: true }),
    ]);
    assertEquals(await saved(a), {
      '["local","task","shared"]': true,
      '["local","session","shared"]': true,
    });
    await a.rpc("layout.tree", { ...task, collapsed: false });
    assertEquals(await saved(b), { '["local","session","shared"]': true });
    for (
      const invalid of [{ kind: "project" }, { id: "" }, { sidecarId: "" }, {
        collapsed: "true",
      }]
    ) {
      await assertRejects(() =>
        a.rpc("layout.tree", { ...task, collapsed: true, ...invalid })
      );
    }
    await assertRejects(() =>
      a.rpc("layout.patch", { treeCollapsed: { invalid: false } })
    );
    assertEquals(await saved(a), { '["local","session","shared"]': true });
  } finally {
    await Promise.all([a.close(), b.close()]);
    await server.stop();
    await oc.stop();
    await fake.stop();
  }
});
test("prefs RPC persists across sidecar restart and broadcasts to other connections", async () => {
  const fake = new FakeLlm(), oc = await selectedNative(fake);
  const clients: WsClient[] = [], servers: SidecarTest[] = [];
  try {
    const server = await SidecarTest.start(oc);
    servers.push(server);
    const a = new WsClient(server.url), b = new WsClient(server.url);
    clients.push(a, b);
    await a.connect();
    await b.connect();
    assertEquals(await a.rpc("prefs.get", {}), DEFAULT_PREFS);
    await assertRejects(() =>
      a.rpc("prefs.set", { key: "thinking", value: "minimal" })
    );
    await a.rpc("prefs.set", { key: "thinking", value: "show" });
    await b.wait((frame) =>
      frame.t === "prefs" && frame.prefs.thinking === "show"
    );
    await assertRejects(() =>
      a.rpc("prefs.set", { key: "keymap", value: ["Ctrl+j"] })
    );
    const keymap = { "palette.open": "Ctrl+j" };
    await a.rpc("prefs.set", { key: "keymap", value: keymap });
    await b.wait((frame) =>
      frame.t === "prefs" && frame.prefs.keymap["palette.open"] === "Ctrl+j"
    );
    await assertRejects(() =>
      a.rpc("prefs.set", { key: "theme", value: "invalid theme" })
    );
    await a.rpc("prefs.set", { key: "theme", value: "extra-theme" });
    await b.wait((frame) =>
      frame.t === "prefs" && frame.prefs.theme === "extra-theme"
    );
    await a.rpc("prefs.set", { key: "theme", value: "otk-light" });
    await b.wait((frame) =>
      frame.t === "prefs" && frame.prefs.theme === "otk-light"
    );
    for (
      const key of [
        "notify.toast",
        "notify.os",
        "notify.sound",
        "notify.badge",
      ] as const
    ) {
      await assertRejects(() => a.rpc("prefs.set", { key, value: "true" }));
      await a.rpc("prefs.set", { key, value: !DEFAULT_PREFS[key] });
      await b.wait((frame) =>
        frame.t === "prefs" && frame.prefs[key] === !DEFAULT_PREFS[key]
      );
    }
    // Independent connections need no observed broadcast before their next intent.
    const layout = {
      ...DEFAULT_PREFS.shellLayout,
      leftWidth: 360,
      leftCollapsed: true,
      rightCollapsed: false,
      rightWidth: 400,
      rightView: "external-view",
      projectCollapsed: {
        '["first","/repo"]': true,
        '["second","/repo"]': false,
      },
    };
    await Promise.all([
      a.rpc("layout.patch", { leftWidth: layout.leftWidth }),
      b.rpc("layout.patch", { leftCollapsed: layout.leftCollapsed }),
      a.rpc("layout.patch", { rightCollapsed: layout.rightCollapsed }),
      b.rpc("layout.patch", { rightWidth: layout.rightWidth }),
      a.rpc("layout.patch", { rightView: layout.rightView }),
      a.rpc("layout.project", {
        sidecarId: "first",
        directory: "/repo",
        collapsed: true,
      }),
      b.rpc("layout.project", {
        sidecarId: "second",
        directory: "/repo",
        collapsed: false,
      }),
    ]);
    for (const client of [a, b]) {
      const frame = await client.wait((frame) =>
        frame.t === "prefs" &&
        frame.prefs.shellLayout.leftWidth === layout.leftWidth &&
        frame.prefs.shellLayout.leftCollapsed === layout.leftCollapsed &&
        frame.prefs.shellLayout.rightCollapsed === layout.rightCollapsed &&
        frame.prefs.shellLayout.rightWidth === layout.rightWidth &&
        frame.prefs.shellLayout.rightView === layout.rightView &&
        frame.prefs.shellLayout.projectCollapsed?.['["first","/repo"]'] ===
          true &&
        frame.prefs.shellLayout.projectCollapsed?.['["second","/repo"]'] ===
          false
      );
      assertEquals(frame.t === "prefs" && frame.prefs.shellLayout, layout);
      assertEquals(
        (await client.rpc<Preferences>("prefs.get", {})).shellLayout,
        layout,
      );
    }
    for (
      const patch of [
        { leftWidth: 199 },
        { leftWidth: 361 },
        { leftCollapsed: "true" },
        { rightCollapsed: null },
        { unknown: true },
        { leftWidth: 200, rightCollapsed: "false" },
        { rightWidth: 279 },
        { rightWidth: 481 },
        { rightView: 1 },
        { rightView: "x".repeat(129) },
        { projectCollapsed: { bad: "true" } },
        { projectCollapsed: [] },
        { projectCollapsed: null },
      ]
    ) {
      await assertRejects(() => a.rpc("layout.patch", patch));
      assertEquals(
        (await b.rpc<Preferences>("prefs.get", {})).shellLayout,
        layout,
        "An invalid field cannot partially save the remaining fields",
      );
    }
    await a.close();
    await b.close();
    await server.stop();
    const restarted = await SidecarTest.start(oc, {
      state: { path: server.statePath },
    });
    servers.push(restarted);
    const c = new WsClient(restarted.url);
    clients.push(c);
    await c.connect();
    assertEquals((await c.rpc<Preferences>("prefs.get", {})).thinking, "show");
    assertEquals((await c.rpc<Preferences>("prefs.get", {})).keymap, keymap);
    assertEquals(
      (await c.rpc<Preferences>("prefs.get", {})).shellLayout,
      layout,
    );
    assertEquals(
      (await c.rpc<Preferences>("prefs.get", {})).theme,
      "otk-light",
    );
    const notificationPrefs = await c.rpc<Preferences>("prefs.get", {});
    for (
      const key of [
        "notify.toast",
        "notify.os",
        "notify.sound",
        "notify.badge",
      ] as const
    ) assertEquals(notificationPrefs[key], !DEFAULT_PREFS[key]);
    const other = await SidecarTest.start(oc);
    servers.push(other);
    const d = new WsClient(other.url);
    clients.push(d);
    await d.connect();
    assertEquals(await d.rpc("prefs.get", {}), DEFAULT_PREFS);
  } finally {
    for (const client of clients) await client.close();
    for (const server of servers) await server.stop();
    await oc.stop();
    await fake.stop();
  }
});
