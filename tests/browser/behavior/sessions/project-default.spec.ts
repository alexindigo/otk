// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { activity, visibleOnScreen } from "../../pages/sessions.ts";
import { taskCrumb } from "../../pages/crumbs.ts";
import {
  expectNoticeGeometry,
  noticeGeometry,
} from "../../pages/notice-geometry.ts";

test.use({ profile: "contract-sessions-default" });
test("sessions.project-memory-precedes-attention-and-defaults-are-visible", {
  tag: ["@sessions", "@attention", "@contracts"],
}, async ({ isolatedState: state, page }, info) => {
  const directory = state.directory;
  const projectURL = `${state.url}/#project/local/${
    encodeURIComponent(directory)
  }`;
  const remember = async (sessionID?: string) => {
    await state.product("layout.location", {
      sidecarId: "local",
      directory,
      ...(sessionID ? { sessionID } : {}),
    });
  };
  const selected = async (id: string) => {
    await expect(page).toHaveURL(new RegExp(`${id}$`));
    await visibleOnScreen(
      taskCrumb(page, id).and(page.locator('[aria-current="page"]')),
    );
  };
  await state.product("layout.patch", { rightCollapsed: true });
  // D103: keep both competing destinations eligible, not just the remembered
  // one. The later cold fallback also needs an eligible newest session.
  for (
    const sessionID of [
      "tstv1-remembered-child",
      "tstv1-urgent-child",
      "tstv1-newest-root",
    ]
  ) {
    await state.product("sessions.opened", { sessionID, opened: true });
  }
  await remember("tstv1-remembered-child");
  await activity(state, "tstv1-urgent-child", "freeze");
  // A cold project route and reload use the same default as a click.
  // Make the collection cold too: either task membership or session rows
  // can already prove the project has items independently of route lookup.
  const stream = await wire(page);
  stream.hold((frame, request) => {
    if (frame.t === "inbox.snapshot" || frame.t === "inbox.patch") return true;
    if (request?.method === "sessions.list") {
      return frame.t === "request.result" || frame.t === "load.chunk";
    }
    return frame.t === "request.result" &&
      request?.method === "navigation.default";
  });
  try {
    await page.goto(projectURL);
    await expect.poll(() =>
      stream.held.filter(({ request }) =>
        request?.method === "navigation.default"
      ).length
    ).toBe(1);
    await expect.poll(() =>
      stream.held.some(({ request }) => request?.method === "sessions.list")
    ).toBe(true);
    await expect.poll(() =>
      stream.held.some(({ frame }) => frame.t === "inbox.snapshot")
    ).toBe(true);
    const hero = page.locator(".otk-pane-hero");
    await expect(hero).toHaveAttribute("data-signal", "loading");
    await expect(hero.getByRole("status")).toBeVisible();
    await expect(hero.getByRole("status")).not.toContainText("No tasks yet");
    await expect(hero.getByRole("status")).not.toContainText("No sessions yet");
  } finally {
    stream.release();
  }
  await selected("tstv1-remembered-child");
  await page.goto(projectURL);
  await page.reload();
  await selected("tstv1-remembered-child");
  await activity(state, "tstv1-urgent-child", "release");
  await expect.poll(() =>
    state.product("navigation.default", {
      directory,
      preferred: "tstv1-remembered-child",
    })
  ).toEqual({ destination: "tstv1-remembered-child", remembered: "selected" });
  // Record real viewing, rather than racing an external preference write against
  // the currently open session's own last-viewed bookkeeping.
  await page.goto(`${state.url}/#/local/tstv1-otk/tstv1-remembered-child`);
  await selected("tstv1-remembered-child");
  await expect.poll(async () =>
    (await state.product("prefs.get", {})).shellLayout.projectLocations?.find((
      p,
    ) => p.directory === directory)?.sessionID
  ).toBe("tstv1-remembered-child");
  await page.goto(`${state.url}/#/local/tstv1-atmosphera`);
  await selected("tstv1-atmosphera");
  await page.locator(
    `.otk-project-row[data-project=${
      JSON.stringify(directory)
    }] .otk-project-open`,
  ).click();
  await selected("tstv1-remembered-child");
  // Same-project clicks must keep the accepted selection despite new attention.
  await activity(state, "tstv1-urgent-child", "freeze");
  await expect.poll(() =>
    state.product("navigation.default", {
      directory,
      preferred: "tstv1-remembered-child",
    })
  ).toEqual({ destination: "tstv1-remembered-child", remembered: "selected" });
  await page.locator(
    `.otk-project-row[data-project=${
      JSON.stringify(directory)
    }] .otk-project-open`,
  ).click();
  await selected("tstv1-remembered-child");
  await activity(state, "tstv1-urgent-child", "release");
  await page.goto(`${state.url}/#/local/tstv1-otk/tstv1-remembered-child`);
  await selected("tstv1-remembered-child");
  await page.reload();
  await selected("tstv1-remembered-child");
  for (
    const [theme, label] of [["otk-dark", "dark"], ["otk-light", "linen"], [
      "otk-light-stone",
      "stone",
    ]]
  ) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.screenshot({
      path: info.outputPath(`sh2-${label}-exact-child.png`),
      fullPage: true,
      animations: "disabled",
    });
  }
  await page.goto(`${state.url}/#/local/tstv1-atmosphera`);
  await selected("tstv1-atmosphera");
  // D103: the competing helper should not win fallback by retaining Open
  // after its attention phase. The fallback still selects the newest Open.
  await state.product("sessions.opened", {
    sessionID: "tstv1-urgent-child",
    opened: false,
  });
  await remember();
  // Seed persisted state for a fresh owner. A bookkeeping broadcast must not
  // replace this tab's own accepted destination while it is still alive.
  await page.goto("about:blank");
  await page.goto(projectURL);
  await selected("tstv1-newest-root");
  await expect(page.locator(".otk-selection-notice")).toHaveCount(0);
  await expect(
    page.locator(".otk-toast-title").filter({
      hasText: "No remembered session",
    }),
  ).toHaveCount(0);
  const neighbours = await noticeGeometry(page, [
    ".otk-project-tabs",
    ".otk-messages",
    ".otk-composer",
  ]);
  await page.goto(`${state.url}/#/local/tstv1-atmosphera`);
  await selected("tstv1-atmosphera");
  await remember("tstv1-missing");
  await page.goto("about:blank");
  await page.goto(projectURL);
  await expect(page.getByRole("button", { name: "Retry", exact: true }))
    .toBeVisible();
  await expect(page).toHaveURL(projectURL);
  await expect(
    page.locator(".otk-toast-title").filter({ hasText: /remembered session/i }),
  ).toHaveCount(0);
  expect(
    (await state.product("prefs.get", {})).shellLayout.projectLocations?.find(
      (p) => p.directory === directory,
    )?.sessionID,
  ).toBe("tstv1-missing");
  await page.goto("about:blank");
  await state.product("sessions.opened", {
    sessionID: "tstv1-remembered-child",
    opened: false,
  });
  await remember("tstv1-remembered-child");
  await page.goto(projectURL);
  await selected("tstv1-newest-root");
  await expect(
    page.locator(".otk-toast-title").filter({ hasText: /remembered session/i }),
  ).toHaveCount(0);
  await page.goto("about:blank");
  await remember("tstv1-atmosphera");
  await page.goto(projectURL);
  await selected("tstv1-newest-root");
  await expect(page.locator(".otk-toast")).toHaveCount(0);
  await expect(page.locator(".otk-selection-notice")).toHaveCount(0);
  await expectNoticeGeometry(page, neighbours);
  for (const theme of ["otk-dark", "otk-light"]) {
    await state.product("prefs.set", { key: "theme", value: theme });
    await expect(page.locator("html")).toHaveAttribute("data-otk-theme", theme);
    await page.screenshot({
      path: info.outputPath(`notice-remembered-${theme}.png`),
      animations: "disabled",
    });
  }
  await expect(page.locator(".otk-toast")).toHaveCount(0);
  await expectNoticeGeometry(page, neighbours);
  await page.goto("about:blank");
  const deleted = "tstv1-deleted-remembered";
  await remember(deleted);
  stream.hold((frame, request) =>
    frame.t === "request.result" && request?.method === "navigation.default" &&
    request.params?.preferred === deleted
  );
  await page.goto(projectURL);
  await expect.poll(() => stream.held.length).toBe(1);
  const [{ frame }] = stream.held.splice(0);
  stream.release();
  // The on-wire deleted verdict is authoritative; the browser must take the
  // same silent fallback as the real deletion in the Docker scenario.
  stream.fault({
    ...frame,
    outcome: {
      ...(frame.outcome as object),
      result: { destination: "tstv1-newest-root", remembered: "deleted" },
    },
  });
  await selected("tstv1-newest-root");
  await expect(page.locator(".otk-toast")).toHaveCount(0);
});
