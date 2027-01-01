// SPDX-License-Identifier: LGPL-3.0-only
// Placement coverage (merge selector):
// projectPlacement from "../../../../packages/protocol/project-placement.ts"
// placeProjectRow from "../../../../packages/client/project-placement.ts"
// projectHierarchy from "../../../../packages/client/inbox.ts"
// createProjectProjection from "../../../../packages/client/project-projection.ts"
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { ClientFrame, ServerFrame } from "@otk/protocol";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test.use({ profile: "contract-sessions-sidebar" });

test("sessions.mark-project-with-quiet-archives-inactive-and-back", {
  tag: ["@sessions", "@contracts", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const { root } = await state.observe<{ root: string }>();
  const directory = `${root}/sidebar/archive-only`;
  const selector = `.otk-project-row[data-project=${
    JSON.stringify(directory)
  }]`;
  const row = page.locator(selector);
  const active = page.locator(`${selector}[data-group=active]`);
  const inactiveSection = page.getByRole("region", {
    name: "Inactive projects",
  });
  const inactive = inactiveSection.locator(selector);
  let releaseMark: (() => void) | undefined;
  let refuseMark: (() => void) | undefined;
  let held = 0;
  const reason = "Project placement was refused by the fixture.";
  await page.routeWebSocket("**/api/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      const frame = parseWsTestFrame<ClientFrame>(message);
      if (frame.t === "request" && frame.method === "projects.inactive") {
        held++;
        releaseMark = () => server.send(message);
        refuseMark = () =>
          socket.send(JSON.stringify(
            {
              t: "request.rejected",
              ref: frame.ref,
              error: {
                code: "permission",
                retry: "none",
                diagnosticID: "project-placement-fixture-refusal",
                facts: { reason },
              },
            } satisfies ServerFrame,
          ));
      } else server.send(message);
    });
  });

  await page.goto(state.url);
  await expect(active).toBeVisible();
  await expect(row).toHaveAttribute("data-rollup", "none");
  const inbox = (await state.product("inbox.get", {})).inbox;
  expect(
    Object.values(inbox.summaries ?? {}).filter((summary) =>
      summary.topology?.parentDirectory === directory
    ).map((summary) => summary.archived),
  ).toEqual([true, true]);
  const disclosure = page.locator(".otk-inactive-toggle");
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.click();

  await row.locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
    .click();
  await expect.poll(() => held).toBe(1);
  await expect(active.getByText("Marking inactive...", { exact: true }))
    .toBeVisible();
  await expect(active).toHaveAttribute("aria-busy", "true");
  releaseMark!();
  await expect.poll(async () =>
    (await state.product("inbox.get", {})).inbox.projects.find((p) =>
      p.directory === directory
    )?.inactive
  ).toBe(true);
  await expect(inactive, "moves to Inactive without reloading").toBeVisible();
  await expect(active).toHaveCount(0);

  await page.reload();
  // Inactive disclosure is tab-local; the project's section is persisted.
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await disclosure.click();
  await expect(inactive).toBeVisible();
  await expect(active).toHaveCount(0);
  await inactive.locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark active", exact: true })
    .click();
  await expect.poll(() => held).toBe(2);
  await expect(inactive.getByText("Marking active...", { exact: true }))
    .toBeVisible();
  await disclosure.click();
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(inactive).toBeVisible();
  releaseMark!();
  await expect(active).toBeVisible();
  await expect(inactive).toHaveCount(0);

  await active.locator(".otk-project-menu > button").click();
  await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
    .click();
  await expect.poll(() => held).toBe(3);
  await expect(active).toHaveAttribute("aria-busy", "true");
  refuseMark!();
  await expect(active).toBeVisible();
  await expect(active).not.toHaveAttribute("aria-busy", "true");
  await expect(inactive).toHaveCount(0);
  await expect(page.getByText(reason, { exact: true })).toBeVisible();
});

test(
  "sessions.inactive-family-inherits-policy-nests-quiet-archives-and-restores",
  {
    tag: ["@sessions", "@contracts", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const family = await state.controller.call<{
      parent: string;
      untracked: string;
      neutral: string;
      clone: string;
      archived: string;
    }>("scenario", {
      lease: state.lease.lease,
      target: "inactive-family",
      action: "hold",
    });
    const row = (path: string) =>
      page.locator(`.otk-project-row[data-project=${JSON.stringify(path)}]`);
    const activeRow = (path: string) =>
      page.locator(
        `.otk-project-row[data-project=${
          JSON.stringify(path)
        }][data-group=active]`,
      );
    const inactiveSection = page.getByRole("region", {
      name: "Inactive projects",
    });
    const inactiveRow = (path: string) =>
      inactiveSection.locator(
        `.otk-project-row[data-project=${JSON.stringify(path)}]`,
      );
    const disclosure = page.locator(".otk-inactive-toggle");

    // Confirm initial topology on the backend: unknown worktree, neutral worktree, remote-grouped clone, and archived worktree.
    await expect.poll(async () => {
      const inbox = (await state.product("inbox.get", {})).inbox;
      const s = inbox.summaries ?? {};
      return {
        unknownAvail: s[family.untracked]?.availability,
        unknownParent: s[family.untracked]?.topology?.parentDirectory,
        neutralParent: s[family.neutral]?.topology?.parentDirectory,
        cloneParent: s[family.clone]?.topology?.parentDirectory,
        cloneGroup: s[family.clone]?.topology?.group,
        archivedFlag: s[family.archived]?.archived,
        archivedParent: s[family.archived]?.topology?.parentDirectory,
        untrackedHasRow: inbox.projects.some((p) =>
          p.directory === family.untracked
        ),
        cloneHasRow: inbox.projects.some((p) => p.directory === family.clone),
      };
    }).toEqual({
      unknownAvail: "unknown",
      unknownParent: family.parent,
      neutralParent: family.parent,
      cloneParent: family.parent,
      cloneGroup: "github.com/org/family",
      archivedFlag: true,
      archivedParent: family.parent,
      untrackedHasRow: false,
      cloneHasRow: false,
    });

    await page.goto(state.url);
    await expect(activeRow(family.parent)).toBeVisible();

    // Mark parent inactive from its menu: parent and ALL quiet children move to Inactive with zero Active rows and zero leaked orphan archives.
    await activeRow(family.parent).locator(".otk-project-menu > button")
      .click();
    await page.getByRole("menuitem", { name: "Mark inactive", exact: true })
      .click();
    await expect(activeRow(family.parent)).toHaveCount(0);
    for (const child of [family.untracked, family.neutral, family.clone]) {
      await expect(activeRow(child)).toHaveCount(0);
    }
    // Zero leaked orphan archive for family in the active sidebar while Inactive is collapsed.
    await expect(
      page.locator(
        `[data-project-section=Active] .otk-archived-toggle, [data-project-section=Archived] .otk-project-row[data-project=${
          JSON.stringify(family.archived)
        }]`,
      ).filter({ hasText: "family" }),
    ).toHaveCount(0);
    await expect(row(family.archived)).toHaveCount(0);

    // Expanding Inactive and the parent's [+] disclosure shows nested quiet children (without duplicate parentLabel qualifier) and nested Archived row.
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await disclosure.click();
    await expect(inactiveRow(family.parent)).toBeVisible();
    const inactiveBranch = inactiveRow(family.parent).locator(
      "xpath=ancestor::section[contains(@class,'otk-tree-node')][1]",
    );
    const inactiveToggle = inactiveBranch.locator(
      ":scope > .otk-tree-heading .otk-tree-toggle",
    );
    await expect(inactiveToggle).toBeVisible();
    if ((await inactiveToggle.getAttribute("aria-expanded")) === "false") {
      await inactiveToggle.click();
    }
    for (const child of [family.untracked, family.neutral, family.clone]) {
      await expect(inactiveRow(child)).toBeVisible();
      await expect(
        inactiveRow(child).locator(".otk-sidebar-row-qualifier", {
          hasText: /^family$/,
        }),
      ).toHaveCount(0);
    }
    const nestedArchiveToggle = inactiveBranch
      .locator("xpath=parent::div[@data-project-root]")
      .locator(".otk-archived-toggle");
    await expect(nestedArchiveToggle).toBeVisible();
    await nestedArchiveToggle.click();
    await expect(inactiveRow(family.archived)).toBeVisible();

    // Reloading keeps the parent in Inactive (collapsed) with zero Active rows.
    await page.reload();
    await expect(disclosure).toHaveAttribute("aria-expanded", "false");
    await expect(activeRow(family.parent)).toHaveCount(0);
    for (const child of [family.untracked, family.neutral, family.clone]) {
      await expect(activeRow(child)).toHaveCount(0);
    }

    // Expand Inactive, expand parent, and click "Mark active" on one child: sets policy="active" and lifts parent into Active while keeping other quiet children in Inactive.
    await disclosure.click();
    await expect(inactiveRow(family.parent)).toBeVisible();
    const reloadedToggle = inactiveRow(family.parent)
      .locator("xpath=ancestor::section[contains(@class,'otk-tree-node')][1]")
      .locator(":scope > .otk-tree-heading .otk-tree-toggle");
    if ((await reloadedToggle.getAttribute("aria-expanded")) === "false") {
      await reloadedToggle.click();
    }
    await expect(inactiveRow(family.untracked)).toBeVisible();
    await inactiveRow(family.untracked).locator(".otk-project-menu > button")
      .click();
    await page.getByRole("menuitem", { name: "Mark active", exact: true })
      .click();

    await expect.poll(async () =>
      (await state.product("inbox.get", {})).inbox.projects.find((p) =>
        p.directory === family.untracked
      )?.policy
    ).toBe("active");
    await expect(activeRow(family.parent)).toBeVisible();
    await expect(activeRow(family.untracked)).toBeVisible();
    await expect(inactiveRow(family.neutral)).toBeVisible();
    await expect(inactiveRow(family.clone)).toBeVisible();

    // Lifted parent's menu offers "Mark active"; clicking it restores the whole family to Active.
    await activeRow(family.parent).locator(".otk-project-menu > button")
      .click();
    const markParentActive = page.getByRole("menuitem", {
      name: "Mark active",
      exact: true,
    });
    await expect(markParentActive).toBeVisible();
    await markParentActive.click();

    await expect.poll(async () =>
      (await state.product("inbox.get", {})).inbox.projects.find((p) =>
        p.directory === family.parent
      )?.inactive
    ).toBe(false);
    await expect(activeRow(family.parent)).toBeVisible();
    await expect(inactiveRow(family.parent)).toHaveCount(0);
    await expect(inactiveRow(family.neutral)).toHaveCount(0);
    await expect(inactiveRow(family.clone)).toHaveCount(0);
  },
);
