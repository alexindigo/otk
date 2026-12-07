// SPDX-License-Identifier: LGPL-3.0-only
// Shared hierarchy consumers retain native family identity across checkouts.
import { assert, assertEquals } from "@std/assert";
import * as client from "@otk/client";
import { createTabs } from "./supervision-fixture.ts";
import { DEFAULT_PREFS } from "@otk/protocol";
import { shellEntry, shellFixture } from "./shell-fixture.ts";

Deno.test("cross-checkout helpers do not enter the breadcrumb until selected", () => {
  const root = shellEntry("human", "/repo");
  const child = shellEntry("failed", "/tree", root.id);
  const tabs = createTabs(() => Promise.reject(new Error("No promotion")));
  tabs.update({
    directory: root.directory,
    entries: [root],
    context: [root, child],
    inbox: {
      projects: [],
      tasks: [{
        id: "task",
        name: "Human task",
        directory: root.directory,
        sessions: [root.id],
        order: 0,
      }],
      seen: {},
      finishes: {},
      pathTemplates: [],
      supervision: {
        failed: {
          state: "needsYou",
          terminal: 10,
          unseen: true,
          outcome: "failed",
        },
      },
    },
  });
  tabs.observeSelection(root.id);
  assertEquals(tabs.taskFor(child.id)?.id, "task");
  assertEquals(tabs.crumbs().map((row) => [row.id, !!row.external]), [[
    root.id,
    false,
  ]]);
  tabs.observeSelection(child.id);
  assertEquals(tabs.state.sessionID, child.id);
  assertEquals(tabs.entry(child.id)?.directory, child.directory);
  assertEquals(tabs.crumbs().map((row) => row.id), [child.id]); // D103
  assertEquals(tabs.path().map((row) => [row.id, !!row.external]), [
    [root.id, true],
    [child.id, false],
  ]);
  tabs.stop();
});

Deno.test("tabs and crumbs borrow the same PH1-local task projection for nested scopes", () => {
  const root = shellEntry("root", "/tree");
  const child = shellEntry("child", "/tree/src", root.id);
  const tabs = createTabs(() => Promise.reject(new Error("No promotion")));
  tabs.update({
    directory: "/tree",
    directories: ["/tree", "/tree/src"],
    entries: [root, child],
    inbox: {
      projects: [],
      tasks: [{
        id: "task",
        name: "Task",
        directory: "/tree",
        sessions: [root.id],
        order: 0,
      }],
      seen: {},
      finishes: {},
      pathTemplates: [],
      supervision: { child: { state: "working", terminal: 0 } },
      entities: {
        "session:child": {
          kind: "session",
          id: "child",
          state: "working",
          previous: "none",
          counts: { working: 1, blocked: 0, finished: 0, unseen: 0 },
        },
      },
    },
  });
  tabs.observeSelection(child.id);
  assertEquals(tabs.taskFor(child.id)?.id, "task");
  assertEquals(tabs.crumbs().map((crumb) => crumb.id), [child.id]); // D103
  assertEquals(tabs.path().map((crumb) => crumb.id), [root.id, child.id]);
  tabs.stop();
});

for (const prefix of ["opcv1", "opcv2"]) {
  Deno.test(`INV-D ${prefix}: remembered child stays exact and only a fresh default resolves to its human root`, async () => {
    const f = shellFixture();
    const root = shellEntry(`${prefix}-root`, "/repo");
    const child = shellEntry(`${prefix}-child`, "/repo", root.id);
    f.entries("local", [child, root]);
    try {
      const project = { sidecarId: "local", directory: "/repo" };
      assertEquals(await f.resources.projectSession(project), {
        destination: root.id,
      });
      assertEquals(
        await f.resources.projectSession(project, child.id),
        { destination: child.id, remembered: "selected" },
      );
    } finally {
      f.resources.stop();
    }
  });

  Deno.test(`INV-D ${prefix}: project click restores the exact saved child route`, async () => {
    const f = shellFixture();
    const root = shellEntry(`${prefix}-root`, "/repo");
    const child = shellEntry(`${prefix}-child`, "/repo", root.id);
    f.entries("local", [root, child]);
    const prefs = {
      ...DEFAULT_PREFS,
      shellLayout: {
        ...DEFAULT_PREFS.shellLayout,
        projectLocations: [{
          sidecarId: "local",
          directory: "/repo",
          sessionID: child.id,
        }],
      },
    };
    const drafts = client.createDrafts();
    const actions = client.createSessionActions(f);
    const guard = client.createInputGuard({
      drafts,
      key: actions.key,
      confirm: () => true,
    });
    const location = { hash: "", pathname: "/", search: "" };
    const nav = client.createShellNavigation({
      ...f,
      actions,
      guard,
      drafts,
      confirm: () => true,
      forkReplyTime: String,
      presence: () => ({ focused: true, visible: true }),
      environment: {
        location,
        history: {
          state: undefined,
          replaceState(_state, _unused, url) {
            if (url) {
              location.hash = new URL(String(url), "http://localhost").hash;
            }
          },
          pushState(_state, _unused, url) {
            location.hash = String(url).slice(String(url).indexOf("#"));
          },
          go() {},
        },
        listen: () => () => {},
      },
    });
    try {
      nav.start();
      f.resources.receive("local", { t: "prefs", prefs });
      nav.openProject({ sidecarId: "local", directory: "/repo" });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assertEquals(f.session.state.selection?.sessionID, child.id);
      assertEquals(location.hash, `#/local/${root.id}/${child.id}`);
    } finally {
      nav.stop();
      f.resources.stop();
    }
  });

  for (const status of ["working", "blocked", "unseen-finished"] as const) {
    Deno.test(`SH1 ${prefix}: AXIOM 1 worktree child ${status} rolls up to Discovered at its root`, () => {
      const f = shellFixture();
      const root = shellEntry(`${prefix}-root`, "/repo");
      const child = shellEntry(`${prefix}-child`, "/tree", root.id);
      if (status === "working") child.status = "busy";
      if (status === "blocked") child.attention.questions = 1;
      f.entries("local", [root, child]);
      f.resources.receive("local", {
        t: "inbox.snapshot",
        generation: "inv-d",
        revision: 0,
        summaryRevision: 0,
        inbox: {
          projects: [],
          tasks: [],
          seen: {},
          finishes: status === "unseen-finished" ? { [child.id]: 10 } : {},
          supervision: {
            [child.id]: {
              state: status === "working"
                ? "working"
                : status === "blocked"
                ? "needsYou"
                : "finishedUnseen",
              terminal: status === "unseen-finished" ? 10 : 0,
            },
          },
          pathTemplates: [],
          summaries: {
            "/tree": {
              directory: "/tree",
              status: "working",
              sessionCount: 1,
              unseenCount: 0,
              lastActivity: 2,
              authority: "current",
              scopes: ["/tree"],
              topology: {
                repoID: "p",
                canonicalRoot: "/repo",
                leafDirectory: "/tree",
                parentDirectory: "/repo",
              },
            },
          },
        },
      });
      try {
        const project = { sidecarId: "local", directory: "/tree" };
        assertEquals(f.resources.projectEntries(project).map((e) => e.id), [
          child.id,
        ]);
        assertEquals(
          client.sessionTree([root, child], [], "/tree").flatMap((group) =>
            group.rows.map((row) => [row.session.id, row.depth])
          ),
          [[child.id, 0]],
        );
        assertEquals(f.resources.tabs(project).discovered(), undefined);
        const tabs = f.resources.tabs({ ...project, directory: "/repo" });
        assert(
          tabs.tabs().some((tab) =>
            tab.kind === "discovered" && tab.id === "discovered" &&
            tabs.belongsToTab(tab.id, child.id)
          ),
          "The root checkout's Discovered tab includes work from the foreign helper",
        );
        tabs.observeSelection(child.id);
        assertEquals(tabs.state.selected, {
          kind: "discovered",
          sessionID: child.id,
        });
        assertEquals(tabs.crumbs()[0], {
          id: root.id,
          kind: "ancestor",
          helper: false,
          depth: 0,
          external: true,
          status: "none",
        });
        assert(
          tabs.tabs().some((tab) => tab.id === "discovered"),
          "The open child's selected root tab must exist even across checkouts",
        );
      } finally {
        f.resources.stop();
      }
    });
  }
}
