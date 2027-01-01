// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import type { EntityState, ServerFrame } from "@otk/protocol";

test.use({ profile: "contract-visual-inbox" });
test("sessions.project-chip-hides-unreported-native-facts", {
  tag: ["@sessions", "@menus", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await openSession(state, page, "tstv1-otk");
  const chip = page.locator(".otk-project-chip-trigger");
  await expect(chip).toBeVisible();
  await expect(chip.locator(".otk-project-avatar")).toHaveCount(0);
  await expect(chip.locator(".otk-status-light")).toHaveCount(1);
  await chip.click();
  const menu = page.locator(".otk-project-chip-menu :popover-open").first();
  await expect(menu.getByRole("heading").locator(".otk-control-label"))
    .toHaveText("otk");
  await expect(menu.getByRole("heading").locator(".otk-project-avatar"))
    .toHaveCount(0);
  await expect(menu.locator(".otk-project-chip-menu-row:visible")).toHaveCount(
    1,
  );
  await expect(menu.locator("[disabled],[aria-disabled=true]")).toHaveCount(0);
  await expect(menu.getByText("No changes", { exact: true })).toHaveCount(0);
  await expect(menu.getByText("This server", { exact: true })).toHaveCount(0);
  await expect(menu.getByText("Edit project", { exact: true })).toHaveCount(0);
});

test("sessions.project-lamp-row-header-share-the-project-publication", {
  tag: ["@sessions", "@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const socket = await wire(page);
  await openSession(state, page, "tstv1-otk");
  const row = page.locator(
    `.otk-project-row[data-project=${
      JSON.stringify(state.directory)
    }] .otk-status-light`,
  );
  const header = page.locator(".otk-project-chip-trigger .otk-status-light");
  await expect(row).toHaveCount(1);
  await expect(header).toHaveCount(1);
  const frames = socket.received as unknown as ServerFrame[];
  const snapshot = [...frames].reverse().find((frame) =>
    frame.t === "inbox.snapshot"
  )!;
  let entityRevision = Math.max(
    snapshot.entityRevision ?? 0,
    ...frames.flatMap((frame) =>
      frame.t === "inbox.entities" && frame.generation === snapshot.generation
        ? [frame.entityRevision]
        : []
    ),
  );
  socket.hold((frame) =>
    frame.t === "inbox.snapshot" || frame.t === "inbox.patch" ||
    frame.t === "inbox.entities"
  );
  const cases: {
    state: EntityState["state"];
    running: boolean;
    unseen?: boolean;
    description: string;
  }[] = [
    { state: "working", running: true, description: "Working" },
    { state: "blocked", running: true, description: "Needs you, work running" },
    {
      state: "finished",
      running: true,
      unseen: true,
      description: "Finished, not seen, work running",
    },
    { state: "none", running: false, description: "No known activity" },
    {
      state: "dependencies",
      running: false,
      description: "Running in terminal (2)",
    },
  ];
  for (const value of cases) {
    socket.fault({
      t: "inbox.entities",
      generation: snapshot.generation,
      entityRevision: ++entityRevision,
      live: true,
      entities: {
        [`project:${state.directory}`]: {
          kind: "project",
          id: state.directory,
          state: value.state,
          previous: "none",
          dependencies: 2,
          liveWork: value.running,
          counts: {
            working: value.running ? 1 : 0,
            blocked: value.state === "blocked" ? 1 : 0,
            finished: value.state === "finished" ? 1 : 0,
            unseen: value.unseen ? 1 : 0,
          },
        },
      },
    });
    const ring = value.running && value.state !== "working";
    for (const light of [row, header]) {
      await expect(light).toHaveAttribute("data-state", value.state);
      await expect(light).toHaveAttribute("aria-label", value.description);
      if (ring) await expect(light).toHaveAttribute("data-running", "true");
      else await expect(light).not.toHaveAttribute("data-running", "true");
    }
  }
  socket.hold((frame) =>
    frame.t === "welcome" || frame.t === "inbox.snapshot" ||
    frame.t === "inbox.patch" || frame.t === "inbox.entities"
  );
  socket.close();
  for (const light of [row, header]) {
    await expect(light).toHaveAttribute("data-state", "none");
    await expect(light).toHaveAttribute("aria-label", "No known activity");
    await expect(light).not.toHaveAttribute("data-running", "true");
  }
});
