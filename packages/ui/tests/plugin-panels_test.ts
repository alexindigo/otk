// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertStrictEquals } from "@std/assert";
import type { PluginPanelView } from "@otk/client";
import {
  createPanelDefinitions,
  mountPluginPanel,
  panelDataMatches,
  type PluginPanelContext,
  type PluginPanelModule,
  pluginPanelSession,
  pluginPanelTask,
  pluginPanelViewState,
} from "../features/plugin-panel.ts";
import { SurfaceRegistry } from "../registries/shell.ts";
import { panelViewFeedback } from "../components/panel-view.ts";

const panel: PluginPanelView = {
  id: "board",
  title: "Board",
  icon: "baby",
  source: "user",
  pluginId: "example",
  digest: "a".repeat(64),
  clientEntry: "client.js",
  panelKey: "plugin:example:board",
};
Deno.test("panel task/session identity follows selection, including Task Home and foreign sidecars", () => {
  const task = {
    id: "task-1",
    name: "Tickets",
    directory: "/repo/worktree",
    order: 0,
    sessions: ["s"],
  };
  const project = { sidecarId: "one", directory: "/repo" };
  assertEquals(pluginPanelTask("one", project, task), {
    sidecarId: "one",
    taskID: "task-1",
    name: "Tickets",
    directory: "/repo/worktree",
    projectKey: "/repo",
  });
  assertEquals(pluginPanelTask("two", project, task), undefined);
  assertEquals(pluginPanelTask("one", project, undefined), undefined);
  assertEquals(pluginPanelTask("one", undefined, task), undefined);
  const selected = { sidecarId: "one", sessionID: "s" };
  const entry = {
    projectID: "p",
    directory: "/repo/worktree",
    hierarchy: { taskID: "task-1" },
  } as import("@otk/protocol").IndexEntry;
  assertEquals(pluginPanelSession("one", selected, entry), {
    ...selected,
    projectID: "p",
    taskID: "task-1",
    directory: "/repo/worktree",
  });
  assertEquals(pluginPanelSession("two", selected, entry), undefined);
  assertEquals(pluginPanelSession("one", undefined, entry), undefined);
});
Deno.test("reactive contributions keep static winners and filter support, with detachable providers", () => {
  const registry = new SurfaceRegistry<
    { id: string; capability?: "plugins"; value: number }
  >();
  const fixed = { id: "fixed", value: 1 };
  registry.register(fixed);
  let items = [{ id: "live", value: 2 }];
  const stop = registry.contribute(
    () => [{ id: "fixed", value: 3 }, ...items, {
      id: "gated",
      value: 4,
      capability: "plugins",
    }],
  );
  assertEquals(registry.available(() => false), [fixed, ...items]);
  items = [{ id: "next", value: 5 }];
  assertEquals(registry.available(() => true).map((item) => item.id), [
    "fixed",
    "next",
    "gated",
  ]);
  stop();
  assertEquals(registry.available(() => true), [fixed]);
});
Deno.test("panel definition identity survives catalog churn but changes with digest/source/sidecar and prunes removal", () => {
  const definitions = createPanelDefinitions((sidecar, panel) => ({
    sidecar,
    panel,
  }));
  const first = definitions("one", [panel])[0];
  assertStrictEquals(definitions("one", [{ ...panel }])[0], first);
  assert(definitions("two", [panel])[0] !== first);
  const next = definitions("one", [panel])[0];
  assert(next !== first);
  const builtin = { ...panel, source: "builtin" as const };
  const beforeDigest = definitions("one", [builtin])[0];
  assert(beforeDigest !== next);
  const digest =
    definitions("one", [{ ...builtin, digest: "b".repeat(64) }])[0];
  assert(digest !== beforeDigest);
  const beforeRemoval = definitions("one", [panel])[0];
  definitions("one", []);
  assert(definitions("one", [panel])[0] !== beforeRemoval);
});
Deno.test("saved plugin views distinguish catalog loading, failure with Retry, and known absence", () => {
  let retries = 0;
  const refresh = () => {
    retries++;
    return Promise.resolve();
  };
  assertEquals(
    pluginPanelViewState(panel.panelKey, { tag: "loading" }, refresh),
    "loading",
  );
  const failed = pluginPanelViewState(panel.panelKey, {
    tag: "failed",
    error: new Error("offline"),
  }, refresh);
  assert(failed && failed !== "loading");
  assertEquals(failed.message, "Plugins could not be loaded.");
  failed.retry();
  assertEquals(retries, 1);
  for (
    const catalog of [
      { tag: "unsupported" as const },
      {
        tag: "ready" as const,
        value: { revision: 1, userPluginsAllowed: true, plugins: [] },
      },
    ]
  ) {
    assertEquals(
      pluginPanelViewState(panel.panelKey, catalog, refresh),
      undefined,
    );
  }
  assertEquals(
    pluginPanelViewState(
      "sessions",
      { tag: "failed", error: "offline" },
      refresh,
    ),
    undefined,
  );
});
Deno.test("panel view failure borrows shared feedback and invokes the exact retry owner", () => {
  let retries = 0;
  assertEquals(panelViewFeedback(undefined), undefined);
  assertEquals(panelViewFeedback("loading"), undefined);
  const feedback = panelViewFeedback({
    message: "Plugins could not be loaded.",
    retry: () => {
      retries++;
    },
  });
  assertEquals(feedback?.failure?.reason, "Plugins could not be loaded.");
  assertEquals(feedback?.action?.label, "Retry");
  feedback?.action?.run();
  assertEquals(retries, 1);
});
Deno.test("panel invalidations match source/plugin and include reconnect", () => {
  const change = {
    t: "plugins.data" as const,
    source: "user" as const,
    pluginId: "example",
    scope: { kind: "global" as const },
    revision: 1,
  };
  assert(panelDataMatches(panel, change));
  assert(panelDataMatches(panel, { t: "reconnect" }));
  assertEquals(
    panelDataMatches(panel, { ...change, source: "builtin" }),
    false,
  );
  assertEquals(
    panelDataMatches(panel, { ...change, pluginId: "other" }),
    false,
  );
});
function mountFixture(module: Promise<PluginPanelModule>, styles?: string) {
  const children: { textContent?: string }[] = [], events: string[] = [];
  let context: PluginPanelContext | undefined;
  const root = {
    ownerDocument: { createElement: () => ({ textContent: "" }) },
    append: (value: { textContent?: string }) => children.push(value),
    replaceChildren: () => {
      children.length = 0;
    },
  } as unknown as HTMLElement;
  const mounted = mountPluginPanel({
    root,
    api: new URL("https://sidecar.test/prefix/api/"),
    panel: { ...panel, styles },
    loader: {
      loadModule: () => module,
      loadStyle: () => Promise.resolve(".board { color: var(--otk-fg); }"),
    },
    context(lifetime) {
      context = {
        ...lifetime,
        panelId: panel.id,
        pluginId: panel.pluginId,
        source: panel.source,
        session: () => undefined,
        project: () => undefined,
        task: () => undefined,
        onSessionChange: () => () => {},
        onProjectChange: () => () => {},
        onTaskChange: () => () => {},
        call: () => Promise.resolve(),
        onDataChanged: () => () => {},
        openFile: () => Promise.resolve(),
      };
      return context;
    },
    loaded: () => events.push("loaded"),
    failed: (cause) => events.push(`error:${(cause as Error).message}`),
  });
  return { ...mounted, root, children, events, context: () => context! };
}
Deno.test("mount owns scoped styles, versioned asset URLs, abort and reverse cleanup", async () => {
  const events: string[] = [];
  const f = mountFixture(
    Promise.resolve({
      mountPanel(_root, ctx) {
        ctx.onDispose(() => events.push("registered"));
        return () => events.push("returned");
      },
    }),
    "panel.css",
  );
  await f.ready;
  assertEquals(f.events, ["loaded"]);
  assertEquals(
    f.children[0].textContent,
    "@scope { .board { color: var(--otk-fg); }\n}",
  );
  assertEquals(
    f.context().assetUrl("icons/icon.svg"),
    `https://sidecar.test/prefix/api/plugins/user/example/${panel.digest}/icons/icon.svg`,
  );
  f.dispose();
  f.dispose();
  assert(f.context().signal.aborted);
  assertEquals(events, ["returned", "registered"]);
  assertEquals(f.children, []);
});
Deno.test("late imports are discarded and cleanup returned by a late async mount runs once", async () => {
  const pending = Promise.withResolvers<PluginPanelModule>(),
    events: string[] = [];
  const f = mountFixture(pending.promise);
  f.dispose();
  pending.resolve({
    mountPanel() {
      events.push("unexpected mount");
    },
  });
  await f.ready;
  assertEquals(events, []);
  assertEquals(f.events, []);
  const cleanup = Promise.withResolvers<() => void>(),
    entered = Promise.withResolvers<void>();
  const g = mountFixture(Promise.resolve({
    mountPanel() {
      entered.resolve();
      return cleanup.promise;
    },
  }));
  await entered.promise;
  g.dispose();
  cleanup.resolve(() => events.push("late cleanup"));
  await g.ready;
  assertEquals(events, ["late cleanup"]);
  assertEquals(g.events, []);
});
Deno.test("failed import and missing mount export are panel-local; a fresh attempt retries", async () => {
  const f = mountFixture(Promise.reject(new Error("load failed")));
  await f.ready;
  assertEquals(f.events, ["error:load failed"]);
  const g = mountFixture(Promise.resolve({}));
  await g.ready;
  assertEquals(g.events, [
    "error:Plugin client must export mountPanel(root, ctx)",
  ]);
  const h = mountFixture(Promise.resolve({ mountPanel() {} }));
  await h.ready;
  assertEquals(h.events, ["loaded"]);
  h.dispose();
});
