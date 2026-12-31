// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertMatch, assertStringIncludes } from "@std/assert";
import { sessionMapControl } from "../components/session-map-control.ts";
import { sessionMapOpenOutcome } from "../components/session-open.ts";
import { openSessionMapSession } from "@otk/client";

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
    /resources\.projectSessionMapCollection\(owner,query,?\)/,
  );
  assertStringIncludes(shell, "New session in this task");
  const lists = await Deno.readTextFile(
    new URL("../features/sessions.tsx", import.meta.url),
  );
  assertStringIncludes(
    lists,
    "props.discoveredLamp ?? collection()?.discoveredLamp",
  );
});
