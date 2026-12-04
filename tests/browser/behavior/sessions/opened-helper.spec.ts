// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";
import {
  crumbRow,
  subagent,
  subagentLamp,
  subagentRows,
  subagents,
  taskCrumb,
} from "../../pages/crumbs.ts";
import { activity, sessionContext } from "../../pages/sessions.ts";

const tags = {
  tag: ["@sessions", "@composer", "@contracts", "@isolated"],
};

test("sessions.root-and-helper-share-one-crumb-template", tags, async ({
  isolatedState: state,
  page,
}, info) => {
  const rootTitle = "QML playground decisions resume";
  const childTitle = "QML playground editor design";
  const root = await seed(state, rootTitle);
  const child = await seed(state, childTitle, root.nativeID);
  await state.product("tasks.create", {
    name: "QML playground",
    directory: state.directory,
    sessions: [root.id],
  });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await openSession(state, page, root.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  await state.product("sessions.opened", { sessionID: root.id, opened: true });
  await state.product("sessions.opened", { sessionID: child.id, opened: true });

  const row = crumbRow(page).getByRole("navigation", { name: "Task sessions" });
  const chips = [taskCrumb(page, root.id), taskCrumb(page, child.id)];
  const inspect = async (current: number, stateName: string) => {
    await expect(chips[current]).toHaveAttribute("aria-current", "page");
    await expect(chips[1 - current]).not.toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(row.locator(".otk-trail-separator:visible")).toHaveCount(1);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const faces = await Promise.all(
      chips.map((chip) =>
        chip.evaluate((control) => {
          const label = control.querySelector<HTMLElement>(".otk-crumb-title")!;
          const face = control.getBoundingClientRect();
          const style = getComputedStyle(label);
          const range = document.createRange();
          range.selectNodeContents(label);
          const text = range.getBoundingClientRect();
          return {
            tag: control.tagName,
            title: label.textContent,
            font: [style.fontFamily, style.fontSize, style.lineHeight],
            weight: style.fontWeight,
            overflow: [style.overflow, style.textOverflow, style.whiteSpace],
            clipped: text.width > label.getBoundingClientRect().width + 1,
            inset: [text.left - face.left, face.right - text.right],
            left: face.left,
            right: face.right,
            middle: face.top + face.height / 2,
          };
        })
      ),
    );
    const [rootFace, childFace] = faces;
    expect(faces.map(({ title }) => title)).toEqual([rootTitle, childTitle]);
    expect(faces.map(({ clipped }) => clipped)).toEqual([false, false]);
    expect(rootFace.tag).toBe(childFace.tag);
    expect(rootFace.font).toEqual(childFace.font);
    expect(rootFace.overflow).toEqual(childFace.overflow);
    expect(Math.abs(rootFace.middle - childFace.middle)).toBeLessThanOrEqual(1);
    const separator = (await row.locator(".otk-trail-separator:visible")
      .boundingBox())!;
    expect(rootFace.right).toBeLessThanOrEqual(separator.x + 1);
    expect(separator.x + separator.width).toBeLessThanOrEqual(
      childFace.left + 1,
    );
    expect(childFace.left - rootFace.right).toBeLessThanOrEqual(
      separator.width + 2 * Math.max(rootFace.inset[1], childFace.inset[1]) + 1,
    );
    await chips[current].blur();
    await page.mouse.move(0, 0);
    await page.screenshot({
      path: info.outputPath(`one-crumb-row-${stateName}-dark.png`),
      animations: "disabled",
      caret: "hide",
    });
    return faces.map(({ weight }) => weight);
  };

  const rootWeights = await inspect(0, "root");
  await chips[1].click();
  const childWeights = await inspect(1, "child");
  expect(childWeights).toEqual([rootWeights[1], rootWeights[0]]);
});

test.describe("delivered helper", () => {
  test.use({ profile: "contract-sessions-default" });
  test(
    "sessions.explicit-helper-stays-in-roster-until-closed",
    tags,
    async ({ isolatedState: state, page }) => {
      const parent = "tstv1-otk", child = "tstv1-urgent-child";
      await state.product("prefs.set", { key: "notify.toast", value: false });
      await state.product("tasks.create", {
        directory: state.directory,
        name: "Review helper",
        sessions: [parent],
      });
      // D103/D104: both the ancestor link and Close handoff need an Open parent.
      await state.product("sessions.opened", {
        sessionID: parent,
        opened: true,
      });
      await openSession(state, page, parent);
      const pill = page.getByRole("button", { name: /^Subagents:/ });
      const menu = page.getByRole("menu", { name: "Subagents", exact: true });
      const row = menu.locator(`[data-subagent="${child}"]`);
      await activity(state, child, "hold");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await row.locator(".otk-subagent-name").click();
      await expect(page).toHaveURL(new RegExp(`${child}$`));
      await activity(state, child, "release");
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "release",
        sessionID: child,
        target: "trail-delivery",
      });
      await page.locator(`[data-crumb="${parent}"]`).click();
      await page.reload();
      await expect(page).toHaveURL(new RegExp(`${parent}$`));
      await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
      await pill.click();
      await expect(row).toBeVisible();
      // A retained delivered child is present without inventing a new unseen lamp.
      await expect(row.locator(".otk-subagent-name .otk-status-light"))
        .toHaveAttribute("data-state", "none");
      await expect(page.getByRole("button", { name: "Clear finished" }))
        .toHaveCount(0);
      await page.keyboard.press("Escape");

      await page.locator(`[data-session="${child}"]`).click();
      await expect(page).toHaveURL(new RegExp(`${child}$`));
      await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
      await sessionContext(page, `[data-session="${child}"]`, "session.close");
      await expect(page).toHaveURL(new RegExp(`${parent}$`));
      await expect(pill).toHaveCount(0);
    },
  );
});

const prompt = (state: TestState, sessionID: string, text: string) =>
  state.product("session.prompt", {
    sessionID,
    mode: "normal",
    parts: [{ kind: "text", text }],
  });

function visibility(page: Page, hidden: boolean) {
  return page.evaluate((hidden) => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: hidden,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: hidden ? "hidden" : "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

test("sessions.explicit-open-of-restored-helper-survives-finish", tags, async ({
  isolatedState: state,
  page,
}) => {
  await state.product("prefs.set", { key: "notify.toast", value: false });
  const parent = await seed(state, "Parent checklist");
  const helper = await seed(state, "Helper findings", parent.nativeID);
  await state.product("tasks.create", {
    name: "Checklist",
    directory: state.directory,
    sessions: [parent.id],
  });
  const pill = subagents(page);
  const held = await state.queue(["The helper finished its checks."], "held");
  try {
    await prompt(state, helper.id, "Check the list.");
    // A restored URL selects the helper without explicitly opening it.
    await page.goto(`${state.url}/#/local/${parent.id}/${helper.id}`);
    await expect(taskCrumb(page, helper.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(pill).toHaveAccessibleName("Subagents: 1 running");
    await taskCrumb(page, helper.id).click();
  } finally {
    await state.release(held.gate);
  }
  await expect(page.getByRole("region", { name: "Transcript", exact: true }))
    .toContainText("The helper finished its checks.");
  await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
});

test("sessions.opened-helpers-are-ordered-crumbs-until-closed", tags, async ({
  isolatedState: state,
  browser,
  page,
}, info) => {
  const firstDay = Date.now();
  const parent = await seed(state, "Review plan");
  // Open in the opposite order to creation, including a nested helper.
  const second = await seed(state, "Check inputs", parent.nativeID);
  const first = await seed(state, "Check outputs", second.nativeID);
  await state.product("prefs.set", { key: "notify.toast", value: false });
  await state.product("tasks.create", {
    name: "Review",
    directory: state.directory,
    sessions: [parent.id],
  });
  // D104: start with the parent Open; helper Open order is still user-driven.
  await state.product("sessions.opened", {
    sessionID: parent.id,
    opened: true,
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await state.product("prefs.set", { key: "theme", value: "otk-dark" });
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await page.clock.setFixedTime(firstDay);
  const frames = await wire(page);
  await openSession(state, page, parent.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  const parentURL = page.url();
  const holdOpenMarks = () =>
    frames.hold((frame, request) =>
      frame.t === "inbox.patch" || frame.t === "inbox.snapshot" ||
      frame.t === "inbox.opened" ||
      frame.t === "request.result" && request?.method === "sessions.opened"
    );
  // One crumb row: retained helpers and active ancestry use the same link.
  const button = (p: Page, name: string) =>
    crumbRow(p).getByRole("link", { name, exact: true });
  const taskRow = (p: Page) =>
    crumbRow(p).getByRole("navigation", { name: "Task sessions" });
  const rowIDs = (p: Page) =>
    taskRow(p).locator("[data-crumb]").evaluateAll((controls) =>
      controls.map((control) => control.getAttribute("data-crumb"))
    );
  const expectOrder = async (p: Page) => {
    await expect.poll(() => rowIDs(p))
      .toEqual([parent.id, first.id, second.id]);
    await expect.poll(() =>
      taskRow(p).locator("button[aria-label], a[aria-label]").evaluateAll(
        (els) => els.map((el) => el.getAttribute("aria-label")),
      )
    ).toEqual(["Review plan", "Check outputs", "Check inputs"]);
  };

  for (const helper of [first, second]) {
    const work = await state.queue(["The review is complete."], "held");
    try {
      await prompt(
        state,
        helper.id,
        helper === first ? "Review the outputs." : "Review the inputs.",
      );
      await subagents(page).click();
      await expect(subagent(page, helper.id)).toBeVisible();
      holdOpenMarks();
      await subagent(page, helper.id).locator(".otk-subagent-name").click();
      await expect(taskCrumb(page, helper.id)).toHaveAttribute(
        "aria-current",
        "page",
      );
      await expect(taskCrumb(page, helper.id)).toHaveCount(1);
      await taskCrumb(page, parent.id).click();
      await expect(
        button(page, helper === first ? "Check outputs" : "Check inputs"),
      ).toBeVisible();
      await expect.poll(() =>
        frames.held.some(({ frame, request }) =>
          frame.t === "request.result" &&
          request?.method === "sessions.opened" &&
          request.params?.sessionID === helper.id
        )
      ).toBe(true);
    } finally {
      frames.release();
      await state.release(work.gate);
    }
  }

  await expectOrder(page);
  await page.reload();
  await expectOrder(page);
  await page.close();
  await state.controller.call("restart", {
    lease: state.lease.lease,
    target: "sidecar",
  });
  const cold = await (await state.newContext(browser, {
    viewport: { width: 1440, height: 900 },
  })).newPage();
  await cold.clock.setFixedTime(firstDay + 86_400_000);
  const after = await wire(cold);
  await cold.goto(parentURL);
  await expectOrder(cold);
  await expect(cold.locator("html")).toHaveAttribute(
    "data-otk-theme",
    "otk-dark",
  );
  await cold.mouse.move(0, 0);
  await cold.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((done) =>
      requestAnimationFrame(() => requestAnimationFrame(() => done()))
    );
  });
  await cold.screenshot({
    path: info.outputPath("opened-helper-crumbs-dark.png"),
    animations: "disabled",
    caret: "hide",
  });
  await button(cold, "Check outputs").click();
  await expect(taskCrumb(cold, first.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(taskCrumb(cold, first.id)).toHaveCount(1);
  // Both helpers are opened. D67 wins over their opposite Open order here.
  const ancestry = taskRow(cold).locator('[data-crumb-path="true"]');
  await expect.poll(() =>
    ancestry.evaluateAll((controls) =>
      controls.map((control) => [
        control.tagName,
        control.getAttribute("data-crumb"),
        control.getAttribute("data-depth"),
      ])
    )
  ).toEqual([
    ["A", parent.id, "0"],
    ["A", second.id, "1"],
    ["A", first.id, "2"],
  ]);
  await expect.poll(() => rowIDs(cold))
    .toEqual([parent.id, second.id, first.id]);
  for (const { id } of [parent, second, first]) {
    await expect(taskCrumb(cold, id)).toHaveAttribute(
      "href",
      new RegExp(`${id}$`),
    );
  }
  await taskCrumb(cold, parent.id).focus();
  await cold.keyboard.press("Tab");
  await expect(taskCrumb(cold, second.id)).toBeFocused();
  await cold.keyboard.press("Tab");
  await expect(taskCrumb(cold, first.id)).toBeFocused();
  const transcript = cold.getByRole("region", { name: "Transcript" });
  await expect(transcript).toContainText("Review the outputs.");
  await expect(transcript).toContainText("The review is complete.");
  await expect(taskCrumb(cold, first.id).locator(".otk-status-light"))
    .toHaveAttribute("data-state", "none");
  await taskCrumb(cold, parent.id).click();
  await expect(taskCrumb(cold, parent.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expectOrder(cold);
  after.hold((frame, request) =>
    frame.t === "inbox.patch" || frame.t === "inbox.snapshot" ||
    frame.t === "inbox.opened" ||
    frame.t === "request.result" && request?.method === "sessions.opened" &&
      request.params?.sessionID === first.id && request.params.opened === false
  );
  try {
    await button(cold, "Check outputs").click({ button: "right" });
    await cold.getByRole("menuitem", { name: "Close session", exact: true })
      .click();
    await expect(taskCrumb(cold, parent.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(button(cold, "Check outputs")).toHaveCount(0);
    await expect.poll(() =>
      after.held.some(({ request }) => request?.params?.opened === false)
    ).toBe(true);
  } finally {
    after.release();
  }
  await cold.reload();
  await expect(button(cold, "Check inputs")).toBeVisible();
  await expect(button(cold, "Check outputs")).toHaveCount(0);
});

test("sessions.server-reopen-survives-a-lost-close-echo", tags, async ({
  isolatedState: state,
  page,
}) => {
  const root = await seed(state, "Review plan");
  const helper = await seed(state, "Check inputs", root.nativeID);
  await state.product("tasks.create", {
    name: "Review",
    directory: state.directory,
    sessions: [root.id],
  });
  for (const sessionID of [root.id, helper.id]) {
    await state.product("sessions.opened", { sessionID, opened: true });
  }
  const frames = await wire(page);
  await openSession(state, page, root.id);
  const crumb = taskCrumb(page, helper.id);
  await expect(crumb).toBeVisible();
  frames.hold((frame) => frame.t === "inbox.opened");
  await sessionContext(page, `[data-crumb="${helper.id}"]`, "session.close");
  await expect(crumb).toHaveCount(0);
  await expect.poll(() => frames.held.length).toBeGreaterThan(0);
  await state.product("sessions.opened", {
    sessionID: helper.id,
    opened: true,
  });
  // Neither Open nor Close sends an echo to this document. Its accepted inbox
  // must still show the retained helper while the parent stays selected.
  await expect(crumb).toBeVisible();
  await expect(taskCrumb(page, root.id)).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test(
  "sessions.opened-helper-survives-navigation-and-parent-turn",
  tags,
  async ({
    isolatedState: state,
    page,
  }) => {
    await state.product("prefs.set", { key: "notify.toast", value: false });
    const parent = await seed(state, "Parent checklist");
    const helper = await seed(state, "Helper findings", parent.nativeID);
    const other = await seed(state, "Other conversation");
    for (
      const [name, id] of [["Checklist", parent.id], ["Other work", other.id]]
    ) {
      await state.product("tasks.create", {
        name,
        directory: state.directory,
        sessions: [id],
      });
      // D103/D104: keep the tab destination and the parent return link Open.
      await state.product("sessions.opened", { sessionID: id, opened: true });
    }
    await openSession(state, page, parent.id);
    const pill = subagents(page);
    const child = taskCrumb(page, helper.id);
    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const held = await state.queue(["The helper finished its checks."], "held");
    try {
      await prompt(state, helper.id, "Check the list.");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await subagent(page, helper.id).locator(".otk-subagent-name").click();
      await expect(child).toHaveAttribute("aria-current", "page");
    } finally {
      await state.release(held.gate);
    }
    await expect(transcript).toContainText("The helper finished its checks.");
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
    await expect(child).toHaveAttribute("aria-current", "page");

    await visibility(page, true);
    await visibility(page, false);
    await expect(child).toHaveAttribute("aria-current", "page");
    await page.reload();
    await expect(child).toHaveAttribute("aria-current", "page");
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");

    await page.getByRole("tab", { name: "Other work", exact: true }).click();
    await expect(taskCrumb(page, other.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await page.getByRole("tab", { name: "Checklist", exact: true }).click();
    await expect(
      child,
      "return to the explicitly opened helper when selecting its task",
    )
      .toHaveAttribute("aria-current", "page");

    await taskCrumb(page, parent.id).click();
    await expect(taskCrumb(page, parent.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await state.queue(["The parent started a new checklist."]);
    await prompt(state, parent.id, "Start another checklist.");
    await expect(transcript).toContainText(
      "The parent started a new checklist.",
    );
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");
    await pill.click();
    await expect(subagentLamp(page, helper.id)).toHaveAttribute(
      "data-state",
      "none",
    );
    await subagent(page, helper.id).locator(".otk-subagent-name").click();
    await expect(child).toHaveAttribute("aria-current", "page");
    await sessionContext(
      page,
      `[data-session="${helper.id}"]`,
      "session.close",
    );
    await expect(taskCrumb(page, parent.id)).toHaveAttribute(
      "aria-current",
      "page",
    );
    await expect(pill).toHaveCount(0);
  },
);

test(
  "sessions.native-opened-helper-survives-clear-until-close",
  tags,
  async ({ isolatedState: state, page }, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await state.product("prefs.set", { key: "notify.toast", value: false });
    const parent = await seed(state, "Review helper results");
    const opened = await seed(
      state,
      "Review settings with the user",
      parent.nativeID,
    );
    const unseen = await seed(
      state,
      "Summarize layout checks",
      parent.nativeID,
    );
    const running = await seed(
      state,
      "Check the keyboard flow",
      parent.nativeID,
    );
    await state.product("tasks.create", {
      directory: state.directory,
      name: "Settings review",
      sessions: [parent.id],
    });
    // D103/D104: keep the parent available for the return link and handoff.
    await state.product("sessions.opened", {
      sessionID: parent.id,
      opened: true,
    });
    await openSession(state, page, parent.id);

    const pill = subagents(page);
    const menu = page.getByRole("menu", { name: "Subagents", exact: true });
    const reply = await state.queue([
      "The settings proposal is ready for review.",
    ], "held");
    try {
      await prompt(state, opened.id, "Prepare the settings proposal.");
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await subagent(page, opened.id).locator(".otk-subagent-name").click();
      await expect(page).toHaveURL(new RegExp(`${opened.id}$`));
    } finally {
      await state.release(reply.gate);
    }
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toContainText("The settings proposal is ready for review.");
    const seen = page.locator(
      `[data-session="${opened.id}"] .otk-status-light`,
    );
    await expect(seen).toHaveAttribute("data-state", "none");
    await page.locator(`[data-crumb="${parent.id}"]`).click();
    await expect(pill).toHaveAccessibleName("Subagents: 1 opened");

    await state.queue(["Layout checks are complete."]);
    await prompt(state, unseen.id, "Summarize the layout checks.");
    await expect(pill).toHaveAccessibleName("Subagents: 1 finished, 1 opened");
    const hold = await state.queue(["Keyboard checks are complete."], "held");
    try {
      await prompt(state, running.id, "Check the keyboard flow.");
      await expect(pill).toHaveAccessibleName(
        "Subagents: 1 finished, 1 running, 1 opened",
      );
      await pill.click();
      for (
        const [group, id, lamp] of [
          ["Finished", unseen.id, "finished"],
          ["Running", running.id, "working"],
          ["Opened", opened.id, "none"],
        ]
      ) {
        const rows = menu.getByRole("group", {
          name: new RegExp(`${group} 1$`),
        });
        await expect(rows.locator("[data-subagent]")).toHaveCount(1);
        await expect(rows.locator(`[data-subagent="${id}"]`)).toBeVisible();
        await expect(subagentLamp(page, id)).toHaveAttribute(
          "data-state",
          lamp,
        );
        await expect(
          pill.locator(
            `.otk-live-count:has(.otk-status-light[data-state="${lamp}"])`,
          ),
        ).toHaveText("1");
      }
      for (
        const [theme, name] of [["otk-dark", "dark"], ["otk-light", "linen"]]
      ) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await page.mouse.move(0, 0);
        await page.screenshot({
          path: info.outputPath(`d91-subagents-${name}.png`),
          fullPage: true,
          animations: "disabled",
        });
      }
      // D91: the title action remains the next tab stop when an unseen finish
      // is actually present. Opened helpers alone do not offer this action.
      const clear = page.getByRole("button", {
        name: "Clear finished",
        exact: true,
      });
      await page.keyboard.press("Escape");
      await expect(pill).toBeFocused();
      await page.keyboard.press("Enter");
      const first = menu.getByRole("menuitem").first();
      await expect(first).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(clear).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(first).toBeFocused();
      await clear.click();
      await expect(subagentRows(page)).toHaveCount(2);
      await expect(subagent(page, unseen.id)).toHaveCount(0);
      await expect(subagentLamp(page, opened.id)).toHaveAttribute(
        "data-state",
        "none",
      );
      await expect(pill).toHaveAccessibleName("Subagents: 1 running, 1 opened");
      await page.keyboard.press("Escape");
      await sessionContext(
        page,
        `[data-session="${opened.id}"]`,
        "session.close",
      );
      await expect(pill).toHaveAccessibleName("Subagents: 1 running");
      await pill.click();
      await expect(subagentRows(page)).toHaveCount(1);
      await expect(subagent(page, opened.id)).toHaveCount(0);
    } finally {
      await state.release(hold.gate);
    }
  },
);
