// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { createSessionRename, hashFor, retryTimingLabel } from "@otk/client";
import {
  bindCrumbItem,
  currentCrumbRetry,
} from "../components/crumb-coordinator.ts";
import {
  type CrumbItem,
  crumbPresentation,
  crumbRetryLabel,
  crumbRowPresentation,
  crumbTitle,
  showCompactCrumbTitle,
} from "../components/crumb-presentation.ts";

const child: CrumbItem = {
  key: "child",
  sessionID: "child",
  title: "Nested session title",
  lamp: { state: "blocked" },
  light: "blocked",
  dependencies: 2,
  retryLabel: "Retry in 5s",
  current: true,
  required: false,
  family: "root",
  link: "child",
  visibleDepth: 1,
  depth: 1,
  helper: true,
  kind: "helper",
  activePath: true,
  actions: { sidecarId: "local", directory: "/project" },
};

Deno.test("compact crumb title preserves the first word and measures one tail character", () => {
  assertEquals(crumbTitle("Nested session title", false), {
    first: "Nested",
    tail: "session title",
  });
  assertEquals(crumbTitle("Nested session title", true), {
    first: "Nested",
    tail: "e",
  });
  assertEquals(crumbTitle("Nested", true), { first: "Nested", tail: "" });
});

Deno.test("crumb presentation uses the published marker, ancestry, title and live lamp", () => {
  const face = crumbPresentation({ ...child, pendingTitle: "Saving title" });
  assertEquals(face.title, "Saving title");
  assertEquals(face.separator, "child");
  assertEquals(face.place["aria-current"], "page");
  assertEquals(face.place.class.includes("otk-navigation"), true);
  assertEquals(face.attributes, {
    "data-crumb": "child",
    "data-depth": 1,
    "data-helper": "true",
    "data-crumb-kind": "helper",
    "data-crumb-path": "true",
  });
  assertEquals([face.light, face.dependencies, face.retryLabel], [
    "blocked",
    2,
    "Retry in 5s",
  ]);
  const measure = crumbPresentation(child, false, true);
  assertEquals([measure.light, measure.dependencies, measure.retryLabel], [
    "none",
    undefined,
    undefined,
  ]);
  const menu = crumbPresentation(child, true);
  assertEquals(menu.attributes["data-crumb"], undefined);
  assertEquals(menu.place["aria-current"], undefined);
  assertEquals(menu.place.class.includes("otk-navigation"), false);
  assertEquals(menu.separator, undefined);
  assertEquals(crumbPresentation({ ...child, link: "peer" }).separator, "peer");
  assertEquals(
    crumbPresentation({ ...child, link: undefined }).separator,
    undefined,
  );
});

Deno.test("crumb row protects the current item and editor without reordering", () => {
  const idle = { ...child, key: "idle", current: false };
  const editor = { ...idle, key: "editor", editing: {} };
  const active = { ...idle, key: "active", required: true };
  assertEquals(crumbRowPresentation([idle, editor, child, active]), {
    current: "child",
    editor: "editor",
    required: ["editor", "child", "active"],
  });
});

Deno.test("a pending crumb uses the busy label even when the row is compact", () => {
  assertEquals(showCompactCrumbTitle(child, true, false), true);
  assertEquals(showCompactCrumbTitle(child, false, false), false);
  assertEquals(showCompactCrumbTitle(child, true, true), false);
  assertEquals(
    showCompactCrumbTitle({ pendingTitle: "Saving title" }, true, false),
    false,
  );
});

Deno.test("crumb coordinator binds matched chip rename, tooltip and current retry", async () => {
  if (!("sessionID" in child)) throw new Error("session fixture required");
  const project = { sidecarId: "local", directory: "/project" };
  const target = { ...project, sessionID: "child", title: child.title };
  const rename = createSessionRename({ rename: () => Promise.resolve() });
  const retry = { attempt: 2, next: 5000 };
  const row = { ...child, actions: { ...child.actions, sidecarId: "", retry } };
  const now = () => 2000;
  rename.start(target, "row");
  assertEquals(bindCrumbItem(row, project, rename, now).editing, undefined);
  rename.start({ ...target, sidecarId: "other" }, "chip");
  assertEquals(bindCrumbItem(row, project, rename, now).editing, undefined);
  rename.start(target, "chip");
  rename.edit("New title");
  const bound = bindCrumbItem(row, project, rename, now);
  assertEquals(bound.editing?.input, "New title");
  assertEquals(bound.tooltip, `${child.title} · /project`);
  assertEquals(bound.href, hashFor(target));
  assertEquals(bound.retryLabel, retryTimingLabel(retry, now()));
  assertEquals(currentCrumbRetry({ ...row, current: false }), undefined);

  const commit = rename.commit("New title");
  const pending = bindCrumbItem(row, project, rename, now);
  assertEquals(pending.editing, undefined);
  assertEquals(pending.pendingTitle, "New title");
  const otherProject = { ...project, sidecarId: "other" };
  assertEquals(
    bindCrumbItem(row, otherProject, rename, now).pendingTitle,
    undefined,
  );
  await commit;
});

Deno.test("liveRetry keeps now() reads off crumb mapping and inside the retrying live crumb only", () => {
  if (!("sessionID" in child)) throw new Error("session fixture required");
  const project = { sidecarId: "local", directory: "/project" };
  const retry = { attempt: 2, next: 5000 };
  const retryingRow = { ...child, actions: { ...child.actions, retry } };
  const quietRow = {
    ...child,
    key: "parent",
    sessionID: "parent",
    current: false,
    actions: { ...child.actions, retry },
  };
  let nowValue = 2000;
  let nowReads = 0;
  const now = () => {
    nowReads++;
    return nowValue;
  };

  const boundRetrying = bindCrumbItem(retryingRow, project, undefined, now, {
    liveRetry: true,
  });
  const boundQuiet = bindCrumbItem(quietRow, project, undefined, now, {
    liveRetry: true,
  });
  assertEquals(nowReads, 0);
  assertEquals(crumbRetryLabel(boundQuiet, false), undefined);
  assertEquals(crumbRetryLabel(boundRetrying, true), undefined);
  assertEquals(nowReads, 0);

  assertEquals(
    crumbRetryLabel(boundRetrying, false),
    retryTimingLabel(retry, 2000),
  );
  assertEquals(nowReads, 1);
  nowValue = 3000;
  assertEquals(
    crumbRetryLabel(boundRetrying, false),
    retryTimingLabel(retry, 3000),
  );
  assertEquals(nowReads, 2);
});
