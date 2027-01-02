// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type {
  PluginCatalogSnapshot,
  PluginControlReceipt,
  PluginsFrame,
  ServerFrame,
} from "@otk/protocol";
import {
  createPlugins,
  joinPluginControls,
  pluginAssetUrl,
  pluginChoiceKey,
  pluginPanels,
  shouldClearPluginControlsOnWelcome,
} from "../plugins.ts";
import { RequestFailure } from "../failures.ts";
import { apiBase } from "../auth.ts";
import { SidecarConnection } from "../connection.ts";
import { createIndex } from "../index.ts";
import { createServerResources } from "../server-resources.ts";
import { promptView } from "../prompt-view.ts";
import { fixtureRequests } from "../../../tests/support/request-wire.ts";
import { fixtureMessagePolicy as messagePolicy } from "../../../tests/support/message-pages.ts";

const sessionID = "tstv1-parent";
Deno.test("plugin panel URLs retain owning sidecar prefixes and reject escaping paths", () => {
  const digest = "a".repeat(64), api = apiBase("https://remote.test/prefix");
  assertEquals(
    pluginAssetUrl(api, "user", "example", digest, "ui/client.mjs"),
    `https://remote.test/prefix/api/plugins/user/example/${digest}/ui/client.mjs`,
  );
  for (
    const path of [
      "/client.js",
      "../client.js",
      "x\\client.js",
      "%2e/client.js",
      "a//b.js",
    ]
  ) {
    assertThrows(
      () => pluginAssetUrl(api, "user", "example", digest, path),
      TypeError,
    );
  }
});
Deno.test("panels consume enabled catalog declarations and preserve view ID across user overrides", () => {
  const plugin = {
    ...catalog.plugins[0],
    digest: "a".repeat(64),
    clientEntry: "client.js",
    panels: [{ id: "board", title: "Board", icon: "baby" }],
  };
  assertEquals(
    pluginPanels({ ...catalog, plugins: [plugin] })[0].panelKey,
    "plugin:example:board",
  );
  assertEquals(
    pluginPanels({ ...catalog, plugins: [{ ...plugin, source: "user" }] })[0]
      .panelKey,
    "plugin:example:board",
  );
  for (
    const change of [
      { enabled: false },
      { paused: true },
      { approvalExpired: true },
      { clientEntry: undefined },
      { digest: undefined },
    ]
  ) {
    assertEquals(
      pluginPanels({ ...catalog, plugins: [{ ...plugin, ...change }] }),
      [],
    );
  }
  const f = fixture();
  f.model.receive({ ...catalog, t: "plugins.snapshot", plugins: [plugin] });
  assertEquals(f.model.panels()[0].title, "Board");
  f.model.stop();
});
Deno.test("panel calls use feature-owned RPC once, unwrap results and preserve public handler reasons", async () => {
  const f = fixture();
  const result = f.model.callPanel("user", "example", "load", {
    projectKey: "/p",
  });
  assertEquals(f.calls[0].method, "plugins.panel.call");
  assertEquals(f.calls[0].params, {
    source: "user",
    pluginId: "example",
    method: "load",
    params: { projectKey: "/p" },
  });
  f.calls.shift()!.resolve({ value: { count: 4 } });
  assertEquals(await result, { count: 4 });
  const failure = f.model.callPanel("user", "example", "fail");
  f.calls.shift()!.reject(
    new RequestFailure({
      code: "plugin.panel-call-failed",
      retry: "new-intent",
      diagnosticID: "test",
      facts: { reason: "Board unavailable" },
    }),
  );
  await assertRejects(() => failure, Error, "Board unavailable");
  assertEquals(f.calls.length, 0);
  f.model.stop();
});
Deno.test("panel calls reject a recovered unavailable result without resubmitting the action", async () => {
  const f = fixture();
  try {
    const result = f.model.callPanel("user", "example", "save");
    f.calls.shift()!.resolve({ resultUnavailable: true });
    await assertRejects(
      () => result,
      Error,
      "The plugin action completed before reconnect, but its return value is no longer available.",
    );
    assertEquals(f.calls, []);
  } finally {
    f.model.stop();
  }
});
const catalog: PluginCatalogSnapshot = {
  revision: 1,
  userPluginsAllowed: true,
  plugins: [{
    source: "builtin",
    pluginId: "example",
    name: "Example",
    enabled: true,
    revision: 0,
    paused: false,
    overridesBuiltin: false,
    approvalExpired: false,
    status: "ready",
    capabilities: { network: false, sendPrompt: true },
    controls: [{
      id: "watch",
      kind: "toggle",
      slot: "composer.settings",
      after: "owner",
      icon: "baby",
      label: "Watch",
      rootOnly: true,
      requiresSettlement: true,
    }],
  }],
};
function controls(
  revision = 0,
  on = false,
): Extract<PluginsFrame, { t: "plugins.controls" }> {
  return {
    t: "plugins.controls",
    sessionID,
    catalogRevision: 1,
    controls: [{
      source: "builtin",
      pluginId: "example",
      controlId: "watch",
      on,
      revision,
      visible: true,
      status: "ready",
    }],
  };
}

Deno.test("client file renderer lookup consumes server precedence and reacts to catalog replacement", () => {
  const f = fixture();
  const renderer = {
    source: "user" as const,
    pluginId: "custom",
    rendererId: "md",
    label: "Custom",
    supportsLineHighlight: true,
    maxRenderBytes: 123,
  };
  try {
    f.model.receive({
      ...catalog,
      t: "plugins.snapshot",
      fileRenderers: { ".md": renderer },
    });
    assertEquals(f.model.fileRendererFor("/notes/PLAN.MD"), renderer);
    assertEquals(f.model.fileRendererFor("plan.txt"), undefined);
    f.model.receive({
      ...catalog,
      revision: 2,
      t: "plugins.snapshot",
      fileRenderers: {},
    });
    assertEquals(f.model.fileRendererFor("plan.md"), undefined);
  } finally {
    f.model.stop();
  }
});
function welcome(supported = true, principal = "local"): ServerFrame {
  return {
    t: "welcome",
    protocol: 13,
    requests: { ...fixtureRequests(), principal },
    messages: messagePolicy,
    sidecar: {
      version: "test",
      build: "test",
      instance: "test",
      harness: {
        kind: "test",
        version: "1",
        url: "http://test",
        capabilities: supported ? ["plugins"] : [],
      },
    },
  };
}
function storage() {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
  } as Storage & { data: Map<string, string> };
}
function fixture(base = "http://one/", journal = storage()) {
  let sequence = 0;
  const calls: {
    method: string;
    params: unknown;
    resolve(value: unknown): void;
    reject(error: unknown): void;
  }[] = [];
  const connection = {
    base: new URL(base),
    connected: true,
    requests: { clientID: "client" },
    rpc: {
      intent: () => ({ clientID: "client", key: `key-${++sequence}` }),
      call(method: string, params: unknown) {
        return new Promise((resolve, reject) =>
          calls.push({ method, params, resolve, reject })
        );
      },
    },
  } as unknown as SidecarConnection;
  const errors: unknown[] = [];
  const model = createPlugins({
    connection,
    storage: journal,
    failed: (error) => errors.push(error),
  });
  function ready() {
    model.receive(welcome());
    model.receive({ t: "plugins.snapshot", ...structuredClone(catalog) });
    model.receive(controls());
    calls.shift()!.resolve(structuredClone(catalog));
  }
  return { model, calls, journal, ready, errors };
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function choice(on: boolean) {
  return {
    source: "builtin" as const,
    pluginId: "example",
    controlId: "watch",
    sessionID,
    on,
  };
}

Deno.test("plugin declarations join only exact selected session and catalog revision", () => {
  const frame = controls();
  assertEquals(joinPluginControls(catalog, frame, sessionID).length, 1);
  assertEquals(joinPluginControls(catalog, frame, "draft-placeholder"), []);
  assertEquals(joinPluginControls(catalog, frame, "tstv1-child"), []);
  assertEquals(
    joinPluginControls({ ...catalog, revision: 2 }, frame, sessionID),
    [],
  );
  assertEquals(
    joinPluginControls(catalog, {
      ...frame,
      controls: [{ ...frame.controls[0], visible: false }],
    }, sessionID),
    [],
  );
  assert(
    pluginChoiceKey({ method: "plugins.control.set", params: choice(true) })
      .includes(sessionID),
  );
});

Deno.test("plugin data listeners receive scoped push and supported reconnect reconciliation, then detach and stop cleanly", () => {
  const f = fixture();
  const changes: unknown[] = [];
  const detach = f.model.onDataChanged((change) => changes.push(change));
  f.model.receive(welcome(false));
  assertEquals(changes, []);
  f.model.receive(welcome());
  const global = {
    t: "plugins.data" as const,
    source: "builtin" as const,
    pluginId: "example",
    scope: { kind: "global" as const },
    revision: 1,
  };
  const project = {
    ...global,
    source: "user" as const,
    scope: { kind: "project" as const, projectKey: "/p" },
    revision: 7,
  };
  f.model.receive(global);
  f.model.receive(project);
  f.model.receive(welcome());
  assertEquals(changes, [{ t: "reconnect" }, global, project, {
    t: "reconnect",
  }]);
  detach();
  f.model.receive(global);
  assertEquals(changes.length, 4);
  f.model.onDataChanged((change) => changes.push(change));
  f.model.stop();
  f.model.receive(project);
  f.model.receive(welcome());
  f.model.onDataChanged((change) => changes.push(change))();
  assertEquals(changes.length, 4);
});

Deno.test("server resources routes plugin data through the sidecar-owned plugin model", () => {
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.rpc.call = () =>
    Promise.resolve(structuredClone(catalog)) as never;
  connection.send = () => {};
  let receive!: (id: string, frame: ServerFrame) => boolean | void;
  const resources = createServerResources({
    index: createIndex(),
    sidecars(listener) {
      receive = listener;
      return {
        state: { list: [] },
        subscribe: () => () => {},
        connection: () => connection,
        start() {},
        stop() {},
        remove() {},
        add: () => Promise.resolve("unused"),
      };
    },
  });
  const changes: unknown[] = [];
  const stop = resources.plugins("local").onDataChanged((change) =>
    changes.push(change)
  );
  const frame = {
    t: "plugins.data" as const,
    source: "user" as const,
    pluginId: "example",
    scope: { kind: "project" as const, projectKey: "/p" },
    revision: 1,
  };
  try {
    receive("local", frame);
    assertEquals(changes, [frame]);
    receive("local", welcome());
    assertEquals(changes, [frame, { t: "reconnect" }]);
  } finally {
    stop();
    resources.stop();
  }
});
Deno.test("older sidecars are unsupported without requesting a plugin method", () => {
  const f = fixture();
  f.model.receive(welcome(false));
  assertEquals(f.model.catalog.tag, "unsupported");
  assertEquals(f.calls, []);
  f.model.stop();
  const unsupported = createPlugins({ connection: {} as SidecarConnection });
  unsupported.receive({ t: "welcome" } as ServerFrame);
  assertEquals(unsupported.catalog.tag, "unsupported");
  unsupported.stop();
});
Deno.test("plugin catalog distinguishes loading, failed, ready and ignores stale reads", async () => {
  const f = fixture();
  assertEquals(f.model.catalog.tag, "loading");
  f.model.receive(welcome());
  f.calls.shift()!.reject(new Error("offline"));
  await tick();
  assertEquals(f.model.catalog.tag, "failed");
  const retry = f.model.refresh();
  f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 4 });
  f.calls.shift()!.resolve(catalog);
  await retry;
  assert(f.model.catalog.tag === "ready");
  assertEquals(f.model.catalog.value.revision, 4);
  f.model.stop();
});
Deno.test("catalog retry stays loading and coalesces duplicate refreshes until the request settles", async () => {
  const f = fixture();
  f.model.receive(welcome());
  f.calls.shift()!.reject(new Error("offline"));
  await tick();
  assertEquals(f.model.catalog.tag, "failed");
  const retry = f.model.refresh();
  assertEquals(f.model.catalog.tag, "loading");
  assertEquals(f.model.refresh(), retry);
  await tick();
  assertEquals(f.model.catalog.tag, "loading");
  assertEquals(f.calls.length, 1);
  f.calls.shift()!.reject(new Error("still offline"));
  await retry;
  assertEquals(f.model.catalog.tag, "failed");
  const next = f.model.refresh();
  assertEquals(f.model.catalog.tag, "loading");
  assertEquals(f.calls.length, 1);
  f.calls.shift()!.resolve(catalog);
  await next;
  assertEquals(f.model.catalog.tag, "ready");
  f.model.stop();
});
Deno.test("instant plugin intent survives stale frame and out-of-order reply", async () => {
  const f = fixture();
  f.ready();
  f.model.chooseControl(choice(true));
  assertEquals(f.model.controls(sessionID)[0].requested, true);
  assertEquals(f.model.controls(sessionID)[0].on, false);
  await tick();
  const request = f.calls.shift()!;
  assertEquals(request.method, "plugins.control.set");
  f.model.receive(controls(2, false));
  request.resolve(
    { ...choice(true), revision: 1 } satisfies PluginControlReceipt,
  );
  await tick();
  assertEquals(f.model.controls(sessionID)[0].on, false);
  assertEquals(f.model.controls(sessionID)[0].revision, 2);
  assertEquals(f.model.controls(sessionID)[0].requested, undefined);
  f.model.receive(controls(1, true));
  assertEquals(f.model.controls(sessionID)[0].on, false);
  f.model.stop();
});
Deno.test("latest queued absolute toggle wins and receipt updates before unsettled retires", async () => {
  const f = fixture();
  f.ready();
  f.model.chooseControl(choice(true));
  await tick();
  f.model.chooseControl(choice(false));
  assertEquals(f.model.controls(sessionID)[0].requested, false);
  f.calls.shift()!.resolve({ ...choice(true), revision: 1 });
  await tick();
  assertEquals(f.model.controls(sessionID)[0].on, true);
  assertEquals(f.model.controls(sessionID)[0].requested, false);
  f.calls.shift()!.resolve({ ...choice(false), revision: 2 });
  await tick();
  assertEquals(f.model.controls(sessionID)[0].on, false);
  assertEquals(f.model.controls(sessionID)[0].requested, undefined);
  f.model.stop();
});
Deno.test("catalog and control frames install a matched pair without transiently removing controls", async () => {
  const f = fixture();
  f.ready();
  await tick();
  f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 2 });
  assertEquals(f.model.controls(sessionID).length, 1);
  f.model.receive({ ...controls(), catalogRevision: 2 });
  assertEquals(f.model.controls(sessionID).length, 1);
  f.model.receive({ ...controls(2, true), catalogRevision: 3 });
  assertEquals(f.model.controls(sessionID)[0].on, false);
  f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 3 });
  assertEquals(f.model.controls(sessionID)[0].on, true);
  assertEquals(f.model.controls(sessionID).length, 1);
  f.model.stop();
});
Deno.test("stale controls cannot park over newer pending controls from another session", async () => {
  for (const staleSession of [sessionID, null]) {
    const f = fixture();
    f.ready();
    await tick();
    f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 3 });
    const nextSession = "tstv1-next";
    f.model.receive({
      ...controls(2, true),
      sessionID: nextSession,
      catalogRevision: 4,
    });
    f.model.receive({
      ...controls(1, false),
      sessionID: staleSession,
      catalogRevision: 2,
    });
    assertEquals(f.model.controls(sessionID)[0].on, false);
    f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 4 });
    assertEquals(f.model.controls(nextSession)[0]?.on, true);
    assertEquals(f.model.controls(nextSession)[0]?.revision, 2);
    assertEquals(f.model.controls(sessionID), []);
    f.model.stop();
  }
});

Deno.test("plugin custody reloads only in same server and principal scope", async () => {
  const f = fixture();
  f.ready();
  f.model.chooseControl(choice(true));
  await tick();
  assert(f.journal.data.size > 0);
  f.model.stop();
  const other = fixture("http://two/", f.journal);
  other.ready();
  assertEquals(other.model.controls(sessionID)[0].requested, undefined);
  const restored = fixture("http://one/", f.journal);
  restored.ready();
  assertEquals(restored.model.controls(sessionID)[0].requested, true);
  restored.model.receive(welcome(true, "someone-else"));
  assertEquals(restored.model.catalog.tag, "loading");
  other.model.stop();
  restored.model.stop();
});
Deno.test("plugin source labels are projected by promptView for ledger and historical prompts", () => {
  const origin = {
    kind: "plugin",
    source: "builtin",
    pluginId: "example",
    label: "Babysitter",
  } as const;
  assertEquals(
    promptView({ text: "Why did you stop?", origin }).origin,
    "Babysitter",
  );
  assertEquals(
    promptView({ text: "ordinary", origin: "shell" }).origin,
    undefined,
  );
  assertEquals(promptView({ text: "ordinary" }).origin, undefined);
});

Deno.test("2.453b: shouldClearPluginControlsOnWelcome clears only on unsupported or principal switch", () => {
  assertEquals(
    shouldClearPluginControlsOnWelcome({
      supported: false,
      previousPrincipal: "alice",
      nextPrincipal: "alice",
    }),
    true,
  );
  assertEquals(
    shouldClearPluginControlsOnWelcome({
      supported: true,
      previousPrincipal: undefined,
      nextPrincipal: "alice",
    }),
    false,
  );
  assertEquals(
    shouldClearPluginControlsOnWelcome({
      supported: true,
      previousPrincipal: "alice",
      nextPrincipal: "alice",
    }),
    false,
  );
  assertEquals(
    shouldClearPluginControlsOnWelcome({
      supported: true,
      previousPrincipal: "alice",
      nextPrincipal: "bob",
    }),
    true,
  );
});

Deno.test("2.453b: same-principal welcome reconnect retains controls and accepts post-restart lower revisions", async () => {
  const f = fixture();
  f.model.receive(welcome(true, "local"));
  f.model.receive({ t: "plugins.snapshot", ...catalog, revision: 5 });
  f.model.receive({ ...controls(3, true), catalogRevision: 5 });
  f.calls.shift()!.resolve({ ...catalog, revision: 5 });
  await tick();
  assertEquals(f.model.controls(sessionID).length, 1);
  assertEquals(f.model.controls(sessionID)[0].on, true);

  // Reconnect with same principal: Babysitter button stays mounted while refreshing.
  f.model.receive(welcome(true, "local"));
  assertEquals(f.model.catalog.tag, "ready");
  assertEquals(f.model.controls(sessionID).length, 1);
  assertEquals(f.model.controls(sessionID)[0].on, true);

  // Server restarted with lower catalog revision (1 < 5) and lower control revision (0 < 3).
  const refreshCall = f.calls.shift()!;
  assertEquals(refreshCall.method, "plugins.list");
  refreshCall.resolve({ ...catalog, revision: 1 });
  await tick();
  assert(f.model.catalog.tag === "ready");
  assertEquals(f.model.catalog.value.revision, 1);
  // Previous controls remain visible until the new epoch's controls frame arrives.
  assertEquals(f.model.controls(sessionID).length, 1);

  f.model.receive({ ...controls(0, false), catalogRevision: 1 });
  assertEquals(f.model.controls(sessionID).length, 1);
  assertEquals(f.model.controls(sessionID)[0].on, false);
  assertEquals(f.model.controls(sessionID)[0].revision, 0);

  // Unsupported welcome clears immediately.
  f.model.receive(welcome(false, "local"));
  assertEquals(f.model.catalog.tag, "unsupported");
  assertEquals(f.model.controls(sessionID), []);
  f.model.stop();
});
