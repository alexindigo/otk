// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { sessionMapControl } from "../components/session-map-control.ts";
import { sessionMapOpenOutcome } from "../components/session-open.ts";
import { openSessionMapSession } from "@otk/client";
import { toggle } from "../components/selection.ts";
import {
  isProjectHomeChrome,
  sessionMapCreateOffer,
  sessionMapEmptyMessage,
  sessionMapSummary,
  sessionMapToggles,
  showSessionMapCrumb,
} from "../components/session-map-presentation.ts";

Deno.test("Map Open reports refused admission with recovery feedback and preserves archive state", async () => {
  const target = { sidecarId: "local", sessionID: "archived" };
  for (const accepted of [false, true]) {
    const calls: string[] = [];
    const opened = await openSessionMapSession({
      id: target.sessionID,
      archived: true,
    }, {
      open() {
        calls.push("open");
        return Promise.resolve(accepted);
      },
      unarchive() {
        calls.push("unarchive");
        return Promise.resolve();
      },
    });
    const outcome = sessionMapOpenOutcome(opened, target, "Archived session");
    assertEquals(outcome.kind, accepted ? "shown" : "refused");
    assertEquals(calls, accepted ? ["open", "unarchive"] : ["open"]);
    if (outcome.kind === "refused") {
      assertStringIncludes(outcome.feedback.text, "did not open");
      assertEquals(
        outcome.feedback.failure?.value.facts?.recovery,
        "Open Sessions and choose the session after resolving any unsaved input",
      );
      assertEquals(outcome.feedback.failure?.value.facts?.target, {
        ...target,
        label: "Archived session",
      });
    }
  }
  const rows = await Deno.readTextFile(
    new URL("../components/ProjectSessions.tsx", import.meta.url),
  );
  assertMatch(
    rows,
    /const opened = session &&\s+await openSession\(session\);/,
  );
  assertStringIncludes(rows, "return sessionMapOpenOutcome(");
});

Deno.test("fixed Session Map control borrows attention, active state and the explicit page-open callback", () => {
  let opened = 0;
  const control = sessionMapControl({
    active: true,
    discovered: { state: "blocked", working: true },
    onOpen() {
      opened++;
    },
  });
  assertEquals(control.attributes["aria-pressed"], "true");
  assertEquals(control.attributes["aria-label"], "Session map");
  assertEquals(control.lamp, { state: "blocked", working: true });
  assertEquals(
    control.tooltip,
    "Session map - view opened tasks, sessions, and discovered sessions.",
  );
  control.open();
  assertEquals(opened, 1);
  const idle = sessionMapControl({
    active: false,
    discovered: { state: "none" },
    onOpen() {},
  });
  assertEquals(idle.attributes["aria-pressed"], "false");
  assertEquals(idle.lamp, undefined);
});

Deno.test("Map glyph and rollup lamp live outside the scrollable task tabs and both homes reuse SessionList", async () => {
  const tabs = await Deno.readTextFile(
    new URL("../components/ProjectTabs.tsx", import.meta.url),
  );
  const map = tabs.indexOf("<MapIcon />");
  assertEquals(map > tabs.indexOf("</ScrollRegion>"), true);
  assertEquals(map < tabs.indexOf('aria-label="New task"'), true);
  assertStringIncludes(
    tabs.slice(map, tabs.indexOf('aria-label="New task"')),
    "<StatusLight",
  );
  assertStringIncludes(tabs, "props.onSelectDiscovered?.(true)");
  assertStringIncludes(tabs, 'title: "Open Session Map"');
  const css = await Deno.readTextFile(
    new URL("../components/ProjectTabs.css", import.meta.url),
  );
  assertStringIncludes(
    css,
    "grid-template-columns: max-content var(--status-light-size)",
  );
  const page = await Deno.readTextFile(
    new URL("../components/DiscoveredPage.tsx", import.meta.url),
  );
  assertStringIncludes(page, "<SessionList {...props} page />");
  const shell = await Deno.readTextFile(
    new URL("../shell/Shell.tsx", import.meta.url),
  );
  const compact = shell.replace(/\s+/g, "");
  assertStringIncludes(compact, "taskMapReadout(home(),query,");
  assertMatch(
    compact,
    /resources\.projectSessionMapCollection\(owner,query,mapFilters\(\),?\)/,
  );
  assertStringIncludes(shell, "sessionMapCreateOffer(");
  assertStringIncludes(shell, "openNewTask(owner)");
  assertEquals(shell.includes("openProjectDraft"), false);
  const projects = await Deno.readTextFile(
    new URL("../features/projects.tsx", import.meta.url),
  );
  assertEquals(projects.includes("openProjectDraft"), false);
  const lists = await Deno.readTextFile(
    new URL("../features/sessions.tsx", import.meta.url),
  );
  assertStringIncludes(
    lists,
    "props.discoveredLamp ?? collection()?.discoveredLamp",
  );
});

Deno.test("map toolbar has two independently pressed controls with exact pre-search counts", () => {
  assertEquals(toggle({ on: true, attributesOnly: true }), {
    "aria-pressed": "true",
  });
  assertEquals(toggle({ on: false, attributesOnly: true }), {
    "aria-pressed": "false",
  });
  assertEquals(
    sessionMapToggles({ showClosed: true, showSubsessions: false }, {
      closedCount: 6,
      subsessionCount: 2,
    }),
    [
      { key: "showClosed", label: "Closed (6)", pressed: true },
      { key: "showSubsessions", label: "Sub-sessions (2)", pressed: false },
    ],
  );
  assertEquals(
    sessionMapToggles({ showClosed: false, showSubsessions: true }, {
      closedCount: 6,
      subsessionCount: 0,
    }).map((row) => row.pressed),
    [false, true],
  );
});

Deno.test("empty task summary explains automatic history and the user's off choice", () => {
  assertEquals(sessionMapEmptyMessage("", true), "No sessions shown");
  assertEquals(sessionMapEmptyMessage("", false), "No sessions yet");
  assertEquals(sessionMapEmptyMessage("missing", true), "No matching sessions");
  assertEquals(
    sessionMapSummary("feats", true, 4, true),
    "No open sessions in feats. Showing closed and archived sessions.",
  );
  assertEquals(
    sessionMapSummary("feats", true, 4, false),
    "No open sessions in feats. Turn on Closed to see session history.",
  );
  assertEquals(
    sessionMapSummary("feats", false, 4, false),
    "Sessions in this task.",
  );
  assertEquals(
    sessionMapSummary(undefined, false, 6, false),
    "Opened work and discovered sessions.",
  );
  assertEquals(
    sessionMapSummary("new", true, 0, false),
    "No open sessions in new.",
  );
});

Deno.test("the page owns its only Session map title while session views keep their return crumb", () => {
  assertEquals(showSessionMapCrumb(true), false);
  assertEquals(showSessionMapCrumb(true, "selected"), false);
  assertEquals(showSessionMapCrumb(false, "selected"), true);
  assertEquals(showSessionMapCrumb(false), false);
});

Deno.test("Add to task anchors to the always-mounted task strip even on a fresh map home", async () => {
  const tabs = await Deno.readTextFile(
    new URL("../components/ProjectTabs.tsx", import.meta.url),
  );
  const strip = tabs.slice(
    tabs.indexOf('class="otk-task-strip"'),
    tabs.indexOf('aria-label="Tasks"'),
  );
  assertStringIncludes(strip, "ref={(node) => pickerAnchor = node}");
  const breadcrumb = tabs.slice(
    tabs.indexOf("<Show when={!props.mapOpen && !props.mapHome}>"),
  );
  assertEquals(breadcrumb.includes("pickerAnchor ="), false);
  assertStringIncludes(tabs, "const origin = trigger ?? pickerAnchor;");
  assertStringIncludes(tabs, "if (captured) startPicker(captured);");
});

Deno.test("task home owns attention for both map counts and rendered rows, without a freshness gate", async () => {
  const shell = await Deno.readTextFile(
    new URL("../shell/Shell.tsx", import.meta.url),
  );
  const compact = shell.replace(/\s+/g, "");
  assertMatch(
    compact,
    /openedMarks\(owner\.directory,?\),resources\.entities\(owner\.sidecarId\),?\)/,
  );
  assertStringIncludes(
    compact,
    'outcome.kind==="map"?outcome.sessions.value??[]:[]',
  );
  assertStringIncludes(compact, "taskMapReadout(home(),query,");
  const metadata = shell.slice(
    shell.indexOf("const mapSession ="),
    shell.indexOf("const mapScope ="),
  );
  assertStringIncludes(metadata, "entityRequiresVisibility(");
  assertStringIncludes(
    metadata,
    "const projected = projectMap()?.session(id);",
  );
  assertStringIncludes(metadata, "if (projected) return projected;");
  assertEquals(
    metadata.indexOf("projectMap()?.session(id)") <
      metadata.indexOf("const outcome = home()"),
    true,
  );
  assertEquals(metadata.includes(".isStale"), false);
});

Deno.test("map sections and task bands have no lamps; toolbar and page title share one heading", async () => {
  const rows = await Deno.readTextFile(
    new URL("../components/ProjectSessions.tsx", import.meta.url),
  );
  const section = rows.slice(
    rows.indexOf('if (initial.row.role === "section")'),
    rows.indexOf('const found = group === "discovered"'),
  );
  assertStringIncludes(section, 'data-map-role="section"');
  assertStringIncludes(section, 'data-map-role="task"');
  assertEquals(section.includes("StatusLight"), false);
  assertEquals(section.includes("SectionHeader"), false);
  const heading = rows.slice(
    rows.indexOf('<div class="otk-project-session-heading">'),
    rows.indexOf('<div class="otk-project-session-content">'),
  );
  for (
    const element of [
      "<h1>",
      "otk-map-summary",
      "<SearchField",
      "sessionMapToggles",
      "selection={toggle(",
      "<ActionButton",
    ]
  ) {
    assertStringIncludes(heading, element);
  }
  assertStringIncludes(rows, "Clear search");
  assertStringIncludes(rows, '<FolderIcon class="otk-chrome-icon" />');
  assertStringIncludes(rows, "contextMenuAtCenter(moreControl!)");
  assertStringIncludes(rows, "props.page && (!props.map || mapRoot())");
  assertStringIncludes(rows, "mapRoot() && mapFace().status");
  const tabs = await Deno.readTextFile(
    new URL("../components/ProjectTabs.tsx", import.meta.url),
  );
  assertEquals(tabs.includes("discoveredPageLocation"), false);
  assertStringIncludes(tabs, "<Show when={!props.mapOpen && !props.mapHome}>");
  assertStringIncludes(tabs, "showSessionMapCrumb(");
});

Deno.test("2.457 sessionMapCreateOffer offers New task on project map and New session in this task on task map", () => {
  assertEquals(sessionMapCreateOffer(false), {
    label: "New task",
    tooltip: "New task - create a task and start a session in it.",
    unshown: "New task dialog did not open.",
    recovery: "Try creating a task again.",
  });
  assertEquals(sessionMapCreateOffer(true), {
    label: "New session in this task",
    tooltip: "New session - start a conversation in this task.",
    unshown: "The new session did not open.",
    recovery: "Try creating a session again.",
  });
});

Deno.test("2.457 isProjectHomeChrome hides breadcrumb row on project landing, loading, and empty task home", () => {
  assertEquals(
    isProjectHomeChrome({
      hasConversation: false,
      hasProjectPane: true,
      loadingProject: false,
      hasTask: false,
    }),
    true,
  );
  assertEquals(
    isProjectHomeChrome({
      hasConversation: false,
      hasProjectPane: false,
      loadingProject: true,
      hasTask: false,
    }),
    true,
  );
  assertEquals(
    isProjectHomeChrome({
      hasConversation: false,
      hasProjectPane: false,
      loadingProject: false,
      hasTask: true,
    }),
    true,
  );
  assertEquals(
    isProjectHomeChrome({
      hasConversation: true,
      hasProjectPane: true,
      loadingProject: true,
      hasTask: true,
    }),
    false,
  );
  assertEquals(
    isProjectHomeChrome({
      hasConversation: false,
      hasProjectPane: false,
      loadingProject: false,
      hasTask: false,
    }),
    false,
  );
});
