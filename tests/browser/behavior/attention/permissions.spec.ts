// SPDX-License-Identifier: LGPL-3.0-only
import type { Commands } from "../../../support/fixture-control.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { file, prompt, reply, seed, tool } from "../../pages/attention.ts";
import {
  crumbRow,
  openBlockedSubagents,
  restorePermissionDock,
  subagent,
  subagentLamp,
  subagents,
} from "../../pages/crumbs.ts";
import {
  openLatestWork,
  sessionStatus,
  showSessions,
} from "../../pages/transcript.ts";

test.use({ profile: "contract-attention-native" });

test.describe(() => {
  test.use({ profile: "contract-attention-permission-grace" });
  test(
    "attention.taller-permission-handoff-keeps-the-transcript-and-controls-in-place",
    {
      tag: ["@attention", "@composer", "@isolated"],
    },
    async ({ isolatedState: state, page }, info) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await state.product("prefs.set", { key: "animationsOff", value: true });
      const session = await seed(state, "Permission handoff geometry");
      const step = (
        action: Extract<
          Commands["scenario"]["action"],
          `permission-grace-${string}`
        >,
      ) =>
        state.controller.call("scenario", {
          lease: state.lease.lease,
          sessionID: session.nativeID,
          action,
        });
      await openSession(state, page, session.id);
      const dock = page.locator(".otk-permission-dock");
      const transcript = page.getByRole("region", {
        name: "Transcript",
        exact: true,
      });
      const command = Array.from(
        { length: 80 },
        (_, i) => `printf 'permission line ${i}'`,
      ).join("\n");
      await tool(state, "read", { filePath: `${state.directory}/README.md` });
      await tool(state, "bash", { command, description: "Tall replacement" });
      await prompt(page, "Read, then request a separate shell permission");
      await step("permission-grace-before");
      await step("permission-grace-persistent");
      await expect(dock.locator(".otk-takeover-where")).toContainText("read");
      const before = await transcript.boundingBox();
      expect(before).not.toBeNull();
      const slotGeometry = () =>
        page.evaluate(() =>
          Object.fromEntries([
            ".otk-permission-dock",
            ".otk-takeover",
            ".otk-composer-dock",
            ".otk-composer-activity-slot",
            ".otk-takeover-notice",
            ".otk-composer-slot",
            ".otk-composer-feedback",
            ".otk-session-docks",
          ].map((name) => {
            const element = document.querySelector(name);
            return [
              name,
              element &&
              {
                height: element.getBoundingClientRect().height,
                reserved: element.getAttribute("style"),
                layout: element.getAttribute("data-composer-layout"),
              },
            ];
          }))
        );
      const initialSlot = await slotGeometry();
      const witness = await transcript.evaluateHandle((element) => {
        const sizes: { x: number; y: number; width: number; height: number }[] =
          [];
        const read = () => {
          const { x, y, width, height } = element.getBoundingClientRect();
          sizes.push({ x, y, width, height });
        };
        const observer = new ResizeObserver(read);
        observer.observe(element);
        return { sizes, observer };
      });
      await dock.getByRole("button", { name: "Allow once", exact: true })
        .click();
      await step("permission-grace-handoff");
      await expect(dock.locator(".otk-takeover-where")).toContainText("bash");
      const title = dock.getByText("Run this command?", { exact: true });
      const details = dock.getByRole("region", { name: "Permission details" });
      await expect(details).toBeVisible();
      await expect.poll(() =>
        details.evaluate((body) => body.scrollHeight > body.clientHeight)
      ).toBe(true);
      await details.focus();
      await expect(details).toBeFocused();
      await page.keyboard.press("End");
      await expect.poll(() => details.evaluate((body) => body.scrollTop))
        .toBeGreaterThan(0);
      await expect(title).toBeInViewport({ ratio: 1 });
      for (const name of ["Allow once", "Always allow", "Reject"]) {
        await expect(dock.getByRole("button", { name, exact: true }))
          .toBeInViewport({ ratio: 1 });
      }
      await info.attach("handoff-layout", {
        body: JSON.stringify({
          before: initialSlot,
          after: await slotGeometry(),
        }),
        contentType: "application/json",
      });
      expect(await transcript.boundingBox()).toEqual(before);
      const observed = await witness.evaluate(({ sizes, observer }) => {
        observer.disconnect();
        return sizes;
      });
      await witness.dispose();
      expect(observed.length).toBeGreaterThan(0);
      expect(
        observed.every((size) =>
          JSON.stringify(size) === JSON.stringify(before)
        ),
      ).toBe(true);
      await dock.getByRole("button", { name: "Reject", exact: true }).click();
      await dock.getByRole("button", { name: "Reject request", exact: true })
        .click();
      await step("permission-grace-release");
      await expect(dock).toHaveCount(0);
    },
  );
});

test("attention.permission-typed-read-edit-rejection-keeps-real-file", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await seed(state, "Typed permission details");
  await openSession(state, page, session.id);
  await tool(state, "read", { filePath: `${state.directory}/README.md` });
  await tool(state, "edit", {
    filePath: `${state.directory}/README.md`,
    oldString: "# OTK fixture",
    newString: "# Changed fixture",
  });
  await prompt(page, "Describe the proposed edit");
  const dock = page.locator(".otk-permission-dock");
  await expect(dock.locator(".otk-takeover-where")).toContainText("read");
  await expect(dock).toContainText("README.md");
  await dock.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(dock).toContainText("README.md");
  await expect(dock).toContainText("+1 / \u22121");
  for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await info.attach(`permission-native-preview-${theme}`, {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  }
  await dock.getByRole("button", { name: "Reject", exact: true }).click();
  await expect(page.locator("textarea[name=rejection]")).toBeVisible();
  await dock.getByRole("button", { name: "Reject request", exact: true })
    .click();
  await expect(dock).toHaveCount(0);
  await sessionStatus(page, session.id, "idle");
  await file(state, "README.md", "# OTK fixture\n");
  await tool(state, "read", { filePath: `${state.directory}/README.md` });
  await prompt(page, "Describe the read permission");
  await expect(dock.locator(".otk-takeover-where")).toContainText("read");
  await expect(dock).toContainText("README.md");
  await dock.getByRole("button", { name: "Reject", exact: true }).click();
  await dock.getByRole("button", { name: "Reject request", exact: true })
    .click();
  await expect(dock).toHaveCount(0);
});
test("attention.permission-once-completes-native-output-and-idle", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Permission once");
  await openSession(state, page, session.id);
  await tool(state, "bash", {
    command: "echo otk",
    description: "permission probe",
  });
  await state.queue(["Permission completed"]);
  await prompt(page, "Run the permission probe");
  await expect(page.locator(".otk-permission-command")).toHaveText("echo otk");
  const rail = page.locator(".otk-permission-dock .otk-dot-rail");
  await expect(rail).toHaveAttribute("data-variant", "arrival");
  const blocked = await page.locator("html").evaluate((root) =>
    getComputedStyle(root).getPropertyValue("--status-light-blocked").trim()
  );
  expect(blocked).not.toBe("");
  await expect(rail).toHaveCSS("--rail-sweep-ink", blocked);
  await expect(rail).not.toHaveAttribute("data-state", "running");
  const bounds = await page.locator(".otk-permission-dock").evaluate((
    dock,
  ) => ({
    dock: dock.getBoundingClientRect().bottom,
    surface: dock.querySelector(".otk-surface")!.getBoundingClientRect().bottom,
  }));
  expect(Math.abs(bounds.dock - bounds.surface)).toBeLessThan(.5);
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.locator(".otk-permission-dock")).toHaveCount(0);
  await openLatestWork(page);
  await expect(page.locator("[data-tool=bash][data-tool-status=completed]"))
    .toContainText("otk");
  await reply(page, session.id, "Permission completed");
  const history = await state.native<
    { parts: { type: string; state?: { output?: string } }[] }[]
  >(`/session/${session.id}/message`);
  expect(
    history.some((m) =>
      m.parts.some((p) => p.type === "tool" && p.state?.output?.includes("otk"))
    ),
  ).toBe(true);
});
test("attention.permission-child-routes-real-parent-dock-to-native-child", {
  tag: ["@attention", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const session = await seed(state, "Parent delegation"),
    frames = await wire(page);
  await openSession(state, page, session.id);
  await tool(state, "task", {
    subagent_type: "general",
    description: "OTK child permission probe",
    prompt: "Run the scripted bash probe",
  });
  await tool(state, "bash", {
    command: "echo otk",
    description: "permission probe",
  });
  await state.queue(["Child completed"]);
  await state.queue(["Parent completed"]);
  await prompt(page, "Delegate the permission probe");
  await expect.poll(async () =>
    (await state.native<unknown[]>(`/session/${session.id}/children`)).length
  ).toBe(1);
  const [child] = await state.native<{ id: string; title: string }[]>(
    `/session/${session.id}/children`,
  );
  await expect(page.locator(".otk-permission-child")).toContainText(
    child.title,
  );
  await expect(page.locator(".otk-permission-command")).toHaveText("echo otk");
  await expect(page.locator(`[data-tab="${child.id}"]`)).toHaveCount(0);
  // D82 warms the supervised helper's transcript without selecting it.
  await expect.poll(() =>
    frames.sent.some(({ frame }) =>
      frame.method === "session.messages" &&
      frame.params?.sessionID === child.id && !frame.params.before
    )
  ).toBe(true);
  const childCrumb = page.locator(`[data-crumb="${child.id}"]`);
  const inventory = subagents(page);
  await expect(childCrumb).toHaveCount(0);
  await openBlockedSubagents(page);
  await expect(subagentLamp(page, child.id))
    .toHaveAttribute("data-state", "blocked");
  await inventory.click();
  await restorePermissionDock(page);
  await expect(page.locator(`[data-session="${child.id}"] .otk-status-light`))
    .toHaveAttribute("data-state", "blocked");
  await expect(
    page.locator(`[data-session="${child.id}"]`).locator(
      "xpath=ancestor::*[@data-parent][1]",
    ),
  ).toHaveAttribute("data-parent", session.id);
  await page.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(page.locator(".otk-permission-dock")).toHaveCount(0);
  await reply(page, session.id, "Parent completed");
  // Decision 58: receiving the helper result acknowledges that exact run. Its
  // parent result remains visible without taking over the parent's view.
  await expect(inventory).toHaveCount(0);
  await expect(childCrumb).toHaveCount(0);
  await expect(
    page.locator(
      `[data-session="${child.id}"] .otk-status-light[data-state="finished"]`,
    ),
  ).toHaveCount(0);
  await expect(page.locator(`[data-tab="${child.id}"]`)).toHaveCount(0);
  expect(
    frames.sent.some(({ frame }) =>
      frame.method === "permission.reply" &&
      frame.params?.sessionID === child.id
    ),
  ).toBe(true);
  expect(
    frames.sent.some(({ frame }) =>
      frame.t === "view" && frame.selected === child.id
    ),
  ).toBe(false);
  const history = await state.native<
    {
      parts: { tool?: string; state?: { status: string; output?: string } }[];
    }[]
  >(`/session/${child.id}/message`);
  expect(
    history.some((m) =>
      m.parts.some((p) =>
        p.tool === "bash" && p.state?.status === "completed" &&
        p.state.output?.includes("otk")
      )
    ),
  ).toBe(true);
});
test.describe("native helper lifecycle", () => {
  test.use({ profile: "isolated" });
  test("sessions.native-helper-phantom-parent-task-rollup-and-crumb-lifetime", {
    tag: ["@sessions", "@attention", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const parent = await seed(state, "No-task parent"),
      child = await seed(state, "Live helper", parent.id),
      other = await seed(state, "Other session");
    await openSession(state, page, other.id);
    await tool(state, "bash", {
      command: "echo otk",
      description: "Helper permission",
    });
    const gate = await state.queue(["Helper finished"], "held");
    await state.native(`/session/${child.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: "Run the helper probe" }],
    });
    const parentTab = page.locator('[data-tab="discovered"]');
    const childTab = page.locator(`[data-tab="${child.id}"]`);
    // The human task rolls up activity; D66 retains the helper's own lamp.
    await expect(parentTab.locator(".otk-status-light"))
      .toHaveAttribute("data-state", "blocked");
    await expect(childTab).toHaveCount(0);
    await page.locator(`.otk-right-panel [data-session="${parent.id}"]`)
      .click();
    const crumb = page.locator(`[data-crumb="${child.id}"]`);
    const helper = subagent(page, child.id);
    await expect(crumb).toHaveCount(0);
    await openBlockedSubagents(page);
    await expect(subagentLamp(page, child.id))
      .toHaveAttribute("data-state", "blocked");
    const target = helper.locator(".otk-subagent-name");
    await expect(target).toHaveText("Live helper");
    await target.click();
    await expect(parentTab).toHaveAttribute("aria-selected", "true");
    const ancestor = page.locator(
      `[data-crumb="${parent.id}"][data-crumb-kind="member"]`,
    );
    await expect(ancestor.locator(".otk-status-light"))
      .toHaveAttribute("data-state", "none");
    await expect(crumb.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "blocked",
    );
    const task = await state.product("tasks.create", {
      directory: state.directory,
      name: "Supervised task",
      sessions: [parent.id],
    });
    const tab = page.locator(`[data-tab="${task.id}"]`);
    await expect(tab.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "blocked",
    );
    await expect(parentTab).toContainText(/Discovered\s*1/);
    await expect(childTab).toHaveCount(0);
    await restorePermissionDock(page);
    await page.getByRole("button", { name: "Allow once", exact: true }).click();
    await expect(crumb.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "working",
    );
    await expect(tab.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "working",
    );
    await crumb.click();
    await expect(page).toHaveURL(new RegExp(`${child.id}$`));
    await state.release(gate.gate);
    // Answer 1: a quiet member stays in the trail while it is open.
    await expect(crumb).toHaveAttribute("aria-current", "page");
    await expect(page.locator(`[data-session="${child.id}"]`)).toBeVisible();
    // The viewed finish is acknowledged; with no evidence left the lamp is grey.
    await expect(tab.locator(".otk-status-light")).toHaveAttribute(
      "data-state",
      "none",
    );
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await page.reload();
    await expect(crumb).toHaveAttribute("aria-current", "page");
    await expect(tab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator(`[data-tab="${child.id}"]`)).toHaveCount(0);
    await page.locator(`[data-crumb="${parent.id}"]`).click();
    // D101: the explicit Open keeps one helper crumb after its root.
    await expect(crumb).toHaveCount(1);
    await expect.poll(() =>
      crumbRow(page).locator("[data-crumb]").evaluateAll((crumbs) =>
        crumbs.map((node) => node.getAttribute("data-crumb"))
      )
    ).toEqual([parent.id, child.id]);
  });
});
test(
  "attention.permission-reopen-always-confirmation-covered-command-and-dirty-reject",
  { tag: ["@attention", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const session = await seed(state, "Permission choices"),
      other = await seed(state, "Other session"),
      frames = await wire(page);
    await openSession(state, page, other.id);
    await tool(state, "bash", {
      command: "echo otk",
      description: "permission probe",
    });
    await state.queue(["Always completed"]);
    await state.native(`/session/${session.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: "Ask while not viewed" }],
    });
    await expect.poll(async () =>
      (await state.native<{ sessionID: string }[]>("/permission")).some((p) =>
        p.sessionID === session.nativeID
      )
    ).toBe(true);
    await openSession(state, page, session.id);
    const dock = page.locator(".otk-permission-dock");
    await dock.locator("h2").click();
    await page.keyboard.press("2");
    await expect(page.locator(".otk-permission-confirm")).toContainText(
      "echo *",
    );
    expect(
      frames.sent.filter(({ frame }) => frame.method === "permission.reply"),
    ).toHaveLength(0);
    await page.getByRole("button", {
      name: "Confirm allow always",
      exact: true,
    }).click();
    await reply(page, session.id, "Always completed");
    await tool(state, "bash", {
      command: "echo covered",
      description: "permission probe",
    });
    await state.queue(["Covered command completed"]);
    await prompt(page, "Use the approved echo pattern");
    await reply(page, session.id, "Covered command completed");
    await openLatestWork(page);
    // Expanded earlier work can move the newer reply outside the virtual range.
    // Use the public navigation owner before inspecting that reply's work.
    await page.keyboard.press("Control+k");
    await page.locator("input[name=command-search]").fill("Jump to latest");
    await page.locator('[data-command="transcript.latest"]').click();
    await openLatestWork(page);
    await expect(
      page.locator("[data-tool-status=completed]").filter({
        hasText: "echo covered",
      }),
    ).toBeVisible();
    expect(
      frames.sent.filter(({ frame }) => frame.method === "permission.reply"),
    ).toHaveLength(1);
    await tool(state, "bash", {
      command: "printf rejected",
      description: "permission probe",
    });
    await state.queue(["Rejection handled"]);
    await prompt(page, "Ask for a different command");
    await expect(page.locator(".otk-permission-command")).toHaveText(
      "printf rejected",
    );
    const pending = (await state.native<{ id: string; sessionID: string }[]>(
      "/permission",
    )).filter((p) => p.sessionID === session.nativeID);
    expect(pending).toHaveLength(1);
    const requestID = pending[0]!.id;
    await dock.locator("h2").click();
    await page.keyboard.press("3");
    const rejection = page.locator("textarea[name=rejection]"),
      first = page.locator(".otk-permission-actions button").first();
    await expect(rejection).toBeVisible();
    await expect(first).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(rejection).toHaveCount(0);
    await expect(first).toBeFocused();
    await page.keyboard.press("3");
    await expect(rejection).toBeVisible();
    await expect(first).toBeFocused();
    const reason = "Please use another approach";
    await rejection.fill(reason);
    await showSessions(page);
    const cdp = await page.context().newCDPSession(page);
    const nativeDialogs: string[] = [];
    // Observe without installing a Playwright handler that blocks the page.
    cdp.on("Page.javascriptDialogOpening", ({ message }) => {
      nativeDialogs.push(message);
    });
    await cdp.send("Page.enable");
    const otkDialogs = page.getByRole("dialog");
    await page.locator(`[data-session="${other.id}"]`).click();
    await expect(otkDialogs).toHaveCount(0);
    expect(nativeDialogs).toEqual([]);
    await expect(page).toHaveURL(new RegExp(`${other.id}$`));
    await expect(dock).toHaveCount(0);

    await page.locator(`[data-session="${session.id}"]`).click();
    await expect(page).toHaveURL(new RegExp(`${session.id}$`));
    await expect(page.locator(".otk-permission-command")).toHaveText(
      "printf rejected",
    );
    await dock.locator("h2").click();
    await page.keyboard.press("3");
    await expect(rejection).toBeVisible();
    await expect(first).toBeFocused();
    await expect(rejection).toHaveValue(reason);
    await expect(otkDialogs).toHaveCount(0);
    expect(nativeDialogs).toEqual([]);
    expect(
      frames.sent.filter(({ frame }) => frame.method === "permission.reply"),
    ).toHaveLength(1);
    await page.getByRole("button", { name: "Reject request", exact: true })
      .click();
    await expect(dock).toHaveCount(0);
    await openLatestWork(page);
    await expect(page.locator("[data-tool-status=denied]")).toBeVisible();
    await expect(page.locator("[data-tool-status=denied] .otk-tool-toggle"))
      .toHaveCSS("text-decoration-line", "line-through");
    await reply(page, session.id, "Rejection handled");
    const replies = frames.sent.filter(({ frame }) =>
      frame.method === "permission.reply"
    ).map(({ frame }) => frame.params);
    expect(replies.some((p) => p?.optionId === "always")).toBe(true);
    expect(replies.slice(1)).toEqual([{
      sessionID: session.id,
      requestID,
      optionId: "reject",
      message: reason,
    }]);
  },
);
