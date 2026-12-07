// SPDX-License-Identifier: LGPL-3.0-only
import { expect, test } from "../../fixtures/evidence.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/transcript.ts";
import type { IndexEntry, IndexOp } from "@otk/protocol";

function publishes(frame: Frame, id: string): boolean {
  return frame.t === "index.snapshot"
    ? (frame.entries as IndexEntry[]).some((entry) => entry.id === id)
    : frame.t === "index.patch" &&
      (frame.ops as IndexOp[]).some((op) =>
        op.op === "upsert" && op.entry.id === id
      );
}

test("messages.session-links-resolve-on-index-admission", {
  tag: "@messages",
}, async ({ state, page }, info) => {
  const senior = await state.native<{ id: string }>("/session", "POST", {
    title: "Senior conversation",
  });
  const title = "Junior cataloging";
  const junior = await state.native<{ id: string }>("/session", "POST", {
    parentID: senior.id,
    title,
  });
  const nativeID = junior.id.slice(junior.id.indexOf("-") + 1);
  const frames = await wire(page);
  await openSession(state, page, senior.id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
  // Delay only real index publications for the mentioned identity. Let the
  // reply and its own completion arrive at the browser normally.
  expect(frames.received.some((frame) => publishes(frame, junior.id))).toBe(
    false,
  );
  frames.hold((frame) => publishes(frame, junior.id));
  await state.queue([
    `Junior is cataloging (session \`${nativeID}\`).\n\nPlain reference: ${nativeID}.`,
  ]);
  await prompt(page, "Who is cataloging?");
  const message = page.locator('[data-role="assistant"]');
  const code = message.getByText(/^Junior is cataloging/);
  const prose = message.getByText(/^Plain reference:/);
  await expect(code).toBeVisible();
  await expect(prose).toBeVisible();
  await expect.poll(() => frames.held.length).toBeGreaterThan(0);
  if (process.env.OTK_SESSION_REFERENCE_CAPTURE) {
    await page.screenshot({
      path: info.outputPath("references-before-admission.png"),
      animations: "disabled",
    });
  }
  for (const paragraph of [code, prose]) {
    const reference = paragraph.getByRole("link", { name: nativeID });
    await expect.soft(reference).toHaveAttribute(
      "href",
      `#/local/${junior.id}`,
    );
  }
  frames.release();
  for (const paragraph of [code, prose]) {
    const pill = paragraph.getByRole("link", { name: title, exact: true });
    await expect(pill).toHaveClass(/\botk-entity-pill\b/);
    await expect(pill.locator(".otk-status-light")).toBeVisible();
  }
  if (process.env.OTK_SESSION_REFERENCE_CAPTURE) {
    await page.screenshot({
      path: info.outputPath("references-after-admission.png"),
      animations: "disabled",
    });
  }
  frames.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "tasks.destination" &&
    request.params?.sessionID === junior.id
  );
  await code.getByRole("link", { name: title, exact: true }).click();
  await expect.poll(() => frames.held.length).toBeGreaterThan(0);
  await expect(page).toHaveURL(new RegExp(`/${junior.id}$`));
  frames.release();
  await expect(page.locator(`[data-crumb="${junior.id}"]`)).toBeVisible();
});

for (const activation of ["click", "hover-click", "enter"] as const) {
  test(`messages.restored-session-pill-first-${activation}`, {
    tag: "@messages",
  }, async ({ state, page }) => {
    const parent = await state.native<{ id: string }>("/session", "POST", {
      title: "Parent conversation",
    });
    const title = "Settings design with the user";
    const child = await state.native<{ id: string }>("/session", "POST", {
      parentID: parent.id,
      title,
    });
    const raw = child.id.slice(child.id.indexOf("-") + 1);
    await openSession(state, page, parent.id);
    await state.product("layout.patch", { rightCollapsed: true });
    await state.queue([`Follow up with \`${raw}\` when ready.`]);
    await prompt(page, "Which helper handled settings?");
    await expect(page.locator(".otk-turn-time")).toHaveText(/^Worked for /);

    await page.reload();
    const pill = page.locator('[data-role="assistant"]').getByRole("link", {
      name: title,
    });
    await expect(pill).toBeVisible();
    if (activation === "enter") {
      await pill.focus();
      await expect(page.getByRole("tooltip")).toContainText(title);
      await page.keyboard.press("Enter");
    } else {
      const { x, y, width, height } = (await pill.boundingBox())!;
      const center = { x: x + width / 2, y: y + height / 2 };
      await page.mouse.move(center.x, center.y);
      if (activation === "hover-click") {
        await expect(page.getByRole("tooltip")).toContainText(raw);
      }
      await page.mouse.down();
      // One CSS pixel of ordinary pointer drift while pressing the same pill.
      await page.mouse.move(center.x + 1, center.y);
      await page.mouse.up();
    }
    await expect(page).toHaveURL(new RegExp(`/${child.id}$`));
    await expect(page.locator(`[data-crumb="${child.id}"]`)).toBeVisible();
  });
}

test("messages.session-link-restored-without-sidebar-row", {
  tag: "@messages",
}, async ({ state, page }) => {
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Parent conversation",
  });
  const child = await state.native<{ id: string }>("/session", "POST", {
    parentID: id,
    title: "Settings design with the user",
  });
  const raw = child.id.slice(child.id.indexOf("-") + 1);
  const unknown = "ses_000000000000UnknownSession";
  await openSession(state, page, id);
  await state.product("layout.patch", { rightCollapsed: true });
  await expect(page.locator('aside[data-side="right"]')).toHaveAttribute(
    "data-collapsed",
    "true",
  );
  const reply = page.locator('[data-role="assistant"]');
  await state.queue([`Follow up in \`${raw}\`. Unresolved: \`${unknown}\`.`]);
  await prompt(page, "Which helper handled settings?");
  const unresolved = reply.getByRole("link", { name: unknown, exact: true });
  await expect(unresolved).toBeVisible();
  await expect(page.locator(".otk-turn-time")).toHaveText(/^Worked for /);
  await page.reload();
  await expect(page.locator('aside[data-side="right"]')).toHaveAttribute(
    "data-collapsed",
    "true",
  );
  const link = reply.getByRole("link", {
    name: "Settings design with the user",
  });
  await expect(link).toBeVisible();
  await expect(link.locator(".otk-status-light")).toBeVisible();
  await expect(unresolved).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/${child.id}$`));
});

test(
  "messages.session-link-opens-referenced-session",
  { tag: "@messages" },
  async ({
    state,
    page,
    context,
  }) => {
    const parent = await state.native<{ id: string }>("/session", "POST", {
      title: "Release preparation",
    });
    const title = "Review release notes";
    const child = await state.native<{ id: string }>("/session", "POST", {
      parentID: parent.id,
      title,
    });
    const unknown = "ses_000000000000UnknownSession";
    const nativeID = child.id.slice(child.id.indexOf("-") + 1);
    const reply =
      `Read the findings in (${nativeID}), or open \`${child.id}\`.\n\nUnresolved reference: \`${unknown}\`.\n\n\`\`\`text\n${nativeID}\n\`\`\``;
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await state.product("prefs.set", { key: "theme", value: "otk-dark" });
    await openSession(state, page, parent.id);
    await state.queue([reply]);
    await prompt(page, "Where are the release notes?");
    const message = page.locator('[data-role="assistant"]');
    const paragraphs = message.locator(".otk-prose-paragraph");
    const links = message.getByRole("link");
    const link = message.getByRole("link", { name: title, exact: true })
      .first();
    await expect(message.getByRole("link", { name: unknown })).toBeVisible();
    await expect(links).toHaveCount(3);
    await expect(message.locator("pre")).toHaveText(nativeID);
    await expect(message.locator("pre").getByRole("link")).toHaveCount(0);
    await expect(link).toHaveClass(/\botk-entity-pill\b/);
    await expect(link.locator(".otk-status-light")).toBeVisible();
    await expect(link).toHaveAccessibleName(title);
    const capture = process.env.OTK_SESSION_LINK_SCREENSHOTS;
    if (capture) {
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        "otk-dark",
      );
      await page.screenshot({
        path: `${capture}/dark-rest.png`,
        animations: "disabled",
      });
      await link.hover();
      await expect(page.getByRole("tooltip")).toContainText(title);
      await page.screenshot({
        path: `${capture}/dark-hover.png`,
        animations: "disabled",
      });
      await page.mouse.move(0, 0);
    }
    await paragraphs.first().evaluate((paragraph) => {
      const range = document.createRange();
      range.selectNodeContents(paragraph);
      const selection = globalThis.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await page.keyboard.press("Control+c");
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`Read the findings in (${nativeID}), or open ${child.id}.`);
    await page.evaluate(() => globalThis.getSelection()?.removeAllRanges());
    await link.click();
    await expect(page).toHaveURL(new RegExp(`/${child.id}$`));
    await expect(page.locator(`[data-crumb="${child.id}"]`)).toBeVisible();
    const history = page.getByRole("navigation", { name: "Session history" });
    await history.getByRole("button").first().click();
    await expect(page).toHaveURL(new RegExp(`/${parent.id}$`));
    const referenced = links.and(message.locator(`a[href$="/${child.id}"]`))
      .first();
    await expect(referenced).toBeVisible();
    await history.getByRole("button").last().click();
    await expect(page).toHaveURL(new RegExp(`/${child.id}$`));
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/${parent.id}$`));
    await expect(referenced).toBeVisible();
    await referenced.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/${child.id}$`));
    await history.getByRole("button").first().click();
    await expect(page).toHaveURL(new RegExp(`/${parent.id}$`));
    await expect(referenced).toBeVisible();

    const renamed =
      "Review the release notes and verify the complete documentation before publishing to the production channel";
    await state.product("session.rename", {
      sessionID: child.id,
      title: renamed,
    });
    await expect(referenced).toHaveAccessibleName(renamed);
    await referenced.focus();
    await expect(page.getByRole("tooltip")).toContainText(renamed);
  },
);
