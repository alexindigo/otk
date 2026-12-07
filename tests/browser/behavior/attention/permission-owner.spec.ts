// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed, tool } from "../../pages/attention.ts";
import {
  openBlockedSubagents,
  restorePermissionDock,
  subagent,
  subagentLamp,
  subagents,
} from "../../pages/crumbs.ts";
import { openLatestWork, showSessions } from "../../pages/transcript.ts";

test.use({ profile: "isolated", timezoneId: "America/Los_Angeles" });
for (
  const view of [
    "direct",
    "crumb",
    "parent",
    "reload",
    "reconnect",
    "cold",
    "publication",
  ]
) {
  test(`attention.permission-owner-helper-${view}`, {
    tag: ["@attention", "@sessions", "@messages", "@transport", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const parent = await seed(state, "Permission owner parent");
    const frames = await wire(page);
    await openSession(state, page, parent.id);
    if (view === "publication") {
      frames.hold((f) => f.t === "index.patch" || f.t === "index.snapshot");
    }
    const childTitle = "Execute optimized-preview-build plan";
    const child = await seed(state, childTitle, parent.id);
    await tool(state, "bash", {
      command: "printf permission-owner-output",
      description: "Helper permission owner probe",
    });
    await state.queue(["Helper permission owner completed"]);
    const prompt = "Run the helper permission probe";
    await state.native(`/session/${child.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: prompt }],
    });
    // Native async acceptance can precede the first provider call on a cold
    // stack. Start the permission witness only once this prompt has arrived.
    await expect.poll(async () => {
      const { requests } = await state.observe<{ requests: unknown[] }>({
        fields: ["requests"],
      });
      return receivedPrompt(requests, prompt);
    }, { timeout: 30_000, message: "Provider received the helper prompt" })
      .toBe(true);
    await expect.poll(async () =>
      (await state.native<{ sessionID: string }[]>("/permission")).some((p) =>
        p.sessionID === child.nativeID
      )
    ).toBe(true);
    if (view === "publication") {
      await expect.poll(() =>
        frames.received.some((f) =>
          f.t === "content" &&
          (f.event as { op?: string })?.op === "permission.upsert"
        )
      ).toBe(true);
      frames.release();
    }
    if (view === "cold") {
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      await page.reload();
    }
    await info.attach("pending-authority-before-presentation", {
      body: JSON.stringify({
        view,
        native: await state.native("/permission"),
        child: await state.product("permission.list", { sessionID: child.id }),
        parent: await state.product("permission.list", {
          sessionID: parent.id,
        }),
        frames: frames.received,
      }),
      contentType: "application/json",
    });
    const parentRow = page.locator(`[data-session="${parent.id}"]`);
    const childRow = page.locator(`[data-session="${child.id}"]`);
    // D35/D62: the parent's count names child sessions, not own permissions.
    await expect(parentRow).toContainText("Children 1");
    await expect(parentRow.getByLabel("Child sessions needing you: 1"))
      .toBeVisible();
    await expect(parentRow.getByTitle("This session's pending permissions"))
      .toHaveCount(0);
    await expect(childRow).toContainText("P 1");
    // 2.67: asking helpers remain inside their human task, with their own lamp.
    const childTab = page.locator(`[data-tab="${child.id}"]`);
    const parentTab = page.locator('[data-tab="discovered"]');
    await expect(childTab).toHaveCount(0);
    const crumb = page.locator(`[data-crumb="${child.id}"]`);
    await expect(crumb).toHaveCount(0);
    const inventory = subagents(page);
    await openBlockedSubagents(page);
    const helper = subagent(page, child.id);
    await expect(subagentLamp(page, child.id)).toHaveAttribute(
      "data-state",
      "blocked",
    );
    if (view === "direct") {
      await page.clock.setFixedTime(Date.now() + 12 * 86400_000 + 60_000);
      await page.goto(`${state.url}/#/local/${child.id}`);
    } else if (view !== "parent" && view !== "publication") {
      const target = helper.locator(".otk-subagent-name");
      await expect(target).toHaveText(childTitle);
      await target.click();
      await expect(crumb).toHaveAttribute("data-crumb-kind", "member");
    } else {
      await inventory.click();
    }
    if (view === "reload") await page.reload();
    if (view === "reconnect") {
      const before = frames.connections().opened;
      frames.close();
      await expect.poll(() => frames.connections().opened).toBeGreaterThan(
        before,
      );
    }
    if (view !== "parent" && view !== "publication") {
      await expect(parentTab).toHaveAttribute("aria-selected", "true");
      await expect(crumb.locator(".otk-status-light")).toHaveAttribute(
        "data-state",
        "blocked",
      );
      await expect(page.locator(`[data-crumb="${parent.id}"]`)).toHaveAttribute(
        "data-crumb-kind",
        "member",
      );
    }
    const requests = await state.product("permission.list", {
      sessionID: child.id,
    });
    const family = await state.product("permission.list", {
      sessionID: parent.id,
    });
    expect(requests).toHaveLength(1);
    expect(family).toEqual(requests);
    await info.attach("permission-owners", {
      body: JSON.stringify({
        view,
        requests,
        family,
        content: frames.received.filter((f) => f.t === "content"),
      }),
      contentType: "application/json",
    });
    await restorePermissionDock(page);
    await expect(page.locator(".otk-permission-command")).toHaveText(
      "printf permission-owner-output",
    );
    for (const name of ["Allow once", "Always allow", "Reject"]) {
      await expect(page.getByRole("button", { name, exact: true }))
        .toBeVisible();
    }
    // D17: the takeover suspends the composer even in a child session.
    const composer = page.locator(".otk-composer");
    await expect(composer).toHaveAttribute("data-takeover", "true");
    await expect(composer).toHaveAttribute("inert", "");
    await expect(composer).toBeHidden();
    // This fixture has no draft in the open session.
    await expect(page.locator(".otk-permission-dock .otk-draft-kept"))
      .toHaveCount(0);
    if (view === "direct") {
      // Permission age must not depend on unfinished session indexing.
      await expect.poll(() => {
        const progress = frames.received.filter((f) =>
          f.t === "digest.progress"
        )
          .at(-1);
        return (progress?.values as
          | { directory?: string; phase: string }[]
          | undefined)?.some((p) => !p.directory && p.phase === "ready") ??
          false;
      }).toBe(true);
      await expect(page.locator(".otk-shell-progress")).toHaveText("");
      await expect(page.locator(".otk-permission-dock .otk-request-age"))
        .toHaveText(/^Session idle 12d(?: \d+(?:\.\d+)?[hms])*$/);
      await expect(
        page.getByRole("button", { name: "Allow once", exact: true }),
      ).toHaveAccessibleDescription(
        /^Permission - grant only this request\. \(1 when focused\)/,
      );
      await expect(
        page.getByRole("button", { name: "Allow once", exact: true }),
      )
        .toHaveAccessibleDescription(
          /Resumes work paused 12d(?: \d+(?:\.\d+)?[hms])* ago$/,
        );
      for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.getByRole("button", { name: "Allow once", exact: true })
          .focus();
        const geometry = await page.locator(".otk-permission-dock").evaluate(
          (dock) => {
            const box = dock.getBoundingClientRect();
            const surface = dock.querySelector(".otk-surface")!
              .getBoundingClientRect();
            const controls = Array.from(
              dock.querySelectorAll(".otk-permission-actions button"),
              (el) => el.getBoundingClientRect(),
            );
            return {
              dockBottom: box.bottom,
              surfaceBottom: surface.bottom,
              viewport: innerHeight,
              controls: controls.map((r) => ({
                top: r.top,
                bottom: r.bottom,
                center: (r.top + r.bottom) / 2,
              })),
            };
          },
        );
        expect(Math.abs(geometry.dockBottom - geometry.surfaceBottom))
          .toBeLessThan(.5);
        expect(geometry.surfaceBottom).toBeLessThanOrEqual(geometry.viewport);
        expect(
          Math.max(...geometry.controls.map((r) => r.center)) -
            Math.min(...geometry.controls.map((r) => r.center)),
        ).toBeLessThan(.5);
        await page.screenshot({
          path: info.outputPath(`permission-owner-${theme}.png`),
        });
      }
      await page.getByRole("button", { name: "Always allow", exact: true })
        .click();
      await expect(
        page.getByRole("button", { name: "Confirm allow always", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("button", { name: "Reject", exact: true }).click();
      await expect(
        page.getByRole("button", { name: "Reject request", exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
    const pendingTool = view === "parent" || view === "publication"
      ? "task"
      : "bash";
    if (pendingTool === "bash") {
      await openLatestWork(page);
      await expect(page.locator("[data-tool=bash]")).toContainText(
        "Awaiting permission",
      );
      await expect(promptBox(page)).toBeHidden();
    }
    // Replies go through the visible existing dock, to the asking helper.
    await page.getByRole("button", { name: "Allow once", exact: true }).click();
    await expect(page.locator(".otk-permission-dock")).toHaveCount(0);
    if (pendingTool === "bash") {
      // Answering a permission does not join the child's conversation.
      await expect(page.getByRole("button", {
        name: "Join the conversation",
        exact: true,
      })).toBeVisible();
      await expect(promptBox(page)).toBeHidden();
    }
    await showSessions(page);
    await expect(parentRow).not.toContainText("P 1");
    await expect(childRow).not.toContainText("P 1");
    await expect.poll(async () =>
      (await state.native<
        {
          parts: {
            tool?: string;
            state?: { status?: string; output?: string };
          }[];
        }[]
      >(`/session/${child.id}/message`))
        .some((m) =>
          m.parts.some((p) =>
            p.tool === "bash" && p.state?.status === "completed" &&
            p.state.output === "permission-owner-output"
          )
        )
    ).toBe(true);
    if (pendingTool === "bash") {
      await openLatestWork(page);
      await expect(page.locator("[data-tool=bash]")).not.toContainText(
        "Awaiting permission",
      );
    }
    expect(
      frames.sent.some(({ frame }) =>
        frame.method === "permission.reply" &&
        frame.params?.sessionID === child.id
      ),
    ).toBe(true);
    await expect.poll(async () =>
      (await state.native<
        {
          info: { role: string; time: { completed?: number } };
          parts: { type: string; text?: string }[];
        }[]
      >(`/session/${child.id}/message`))
        .some((m) =>
          m.info.role === "assistant" && m.info.time.completed !== undefined &&
          m.parts.some((p) =>
            p.type === "text" && p.text === "Helper permission owner completed"
          )
        )
    ).toBe(true);
  });
}
