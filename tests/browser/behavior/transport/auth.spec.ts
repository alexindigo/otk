// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { expectPublicSession } from "../../pages/auth.ts";
import type { Locator } from "@playwright/test";

async function signInRefusal(form: Locator, label: string) {
  const page = form.page();
  const announcement = page.getByRole("alert", { name: /^Signing in failed/ });
  const failure = page.locator('.otk-toast[data-kind="error"]').filter({
    has: announcement,
  });
  await expect(failure).toHaveCount(1);
  await expect(announcement).toHaveAccessibleName(
    "Signing in failed: Check your username and password",
  );
  await expect(announcement.getByText(label, { exact: true })).toBeVisible();
  await expect(failure).toHaveAttribute("data-note", /operation\//);
  await expect(failure).toContainText("Check your username and password");
  await expect(failure.getByRole("button", { name: "Retry", exact: true }))
    .toHaveCount(0);
  await expect(failure).not.toContainText("bootstrap.login");
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.locator("input[name=password]")).toBeEditable();
  await expect(form.locator("input[name=password]")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await page.clock.fastForward(7000);
  await expect(failure).toBeVisible();
  return failure;
}

test(
  "transport.setup-password-cookie",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page, browser }) => {
    const { url } = await state.controller.call<{ url: string }>("auxiliary", {
      lease: state.lease.lease,
      kind: "setup",
    });
    await page.goto(url);
    await expect(page.locator("button[name=type]")).toHaveAccessibleName(
      "Sign-in method: Password",
    );
    await expect(page.locator("input[name=type]")).toHaveValue("password");
    // The sign-in form must be interactive even while D71 history arrows are
    // disabled on the fresh tab behind it.
    await expect(page.locator(".otk-auth-view [disabled]")).toHaveCount(0);
    await page.locator("input[name=username]").fill("geometry-user");
    await page.locator("input[name=password]").fill("geometry-password");
    await page.locator(".otk-auth-view button[type=submit]").click();
    await expect(page.locator(".otk-auth-view")).toHaveCount(0);
    await expect(page.locator(".otk-corner-right")).toBeEnabled();
    expect(
      (await page.context().cookies(url)).some((cookie) => cookie.httpOnly),
    ).toBe(true);
    const context = await state.newContext(browser),
      fresh = await context.newPage();
    await fresh.goto(url);
    await fresh.locator("input[name=username]").fill("geometry-user");
    await fresh.locator("input[name=password]").fill("geometry-password");
    await fresh.locator(".otk-auth-view button[type=submit]").click();
    await expect(fresh.locator(".otk-auth-view")).toHaveCount(0);
    await expect(fresh.locator(".otk-corner-right")).toBeEnabled();
    expect((await context.cookies(url)).some((cookie) => cookie.httpOnly)).toBe(
      true,
    );
    const open = await state.controller.call<{ url: string }>("auxiliary", {
      lease: state.lease.lease,
      kind: "open-setup",
    });
    await page.goto(open.url);
    await page.locator("button[name=type]").click();
    await page.getByRole("option", { name: "None", exact: true }).click();
    await page.locator(".otk-auth-view button[type=submit]").click();
    await expect(page.locator(".otk-auth-view")).toHaveCount(0);
    await expect(page.locator(".otk-corner-right")).toBeEnabled();
    await expect(page.locator(".otk-server-status[data-connection=local]"))
      .toHaveAttribute("aria-label", /: connected;/);
    await expectPublicSession(context.request, open.url, {
      authenticated: true,
      setupRequired: false,
      authType: "none",
    }, ["geometry-password"]);
  },
);

test(
  "transport.password-login",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    await page.clock.install();
    const session = await state.native<{ id: string; directory: string }>(
      "/session",
      "POST",
      {
        title: "Password session",
      },
    );
    const { url } = await state.controller.call<{ url: string }>("auxiliary", {
      lease: state.lease.lease,
      kind: "password",
    });
    await page.goto(url);
    await page.locator("input[name=username]").fill("tester");
    await page.locator("input[name=password]").fill("wrong");
    await page.locator(".otk-auth-view button[type=submit]").click();
    // The auth owner already gives the next step in the credential reason.
    const failure = await signInRefusal(
      page.locator(".otk-auth-view"),
      "This server",
    );
    await failure.getByRole("button", {
      name: "Dismiss notification",
      exact: true,
    })
      .click();
    await expect(failure).toHaveCount(0);
    await page.locator("input[name=password]").fill("secret");
    await expect(page.locator("input[name=password]")).not.toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await page.locator(".otk-auth-view button[type=submit]").click();
    await expect(page.locator(".otk-auth-view")).toHaveCount(0);
    await expect(page.locator(".otk-server-status[data-connection=local]"))
      .toHaveAttribute("aria-label", /: connected;/);
    await page.locator(
      `[data-project="${session.directory}"] .otk-project-open`,
    ).click();
    await page.getByRole("button", { name: "Open right panel", exact: true })
      .click();
    await page.getByRole("complementary", { name: "Right panel", exact: true })
      .getByRole("tab", { name: "Sessions", exact: true }).click();
    await expect(page.locator(`[data-session="${session.id}"]`)).toBeVisible();
    await expect(page.locator("[data-session]")).toHaveCount(1);
  },
);

test(
  "transport.authenticated-remote",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page }, info) => {
    await page.clock.install();
    const local = await state.native<{ directory: string; projectID: string }>(
      "/session",
      "POST",
      { title: "First host" },
    );
    const remote = await state.controller.call<
      {
        url: string;
        session: { id: string; directory: string; projectID: string };
      }
    >("auxiliary", { lease: state.lease.lease, kind: "remote-password" });
    if (info.project.name.startsWith("oc-2.")) {
      expect(local.projectID).toBe("global");
      expect(remote.session.projectID).toBe("global");
    }
    await page.goto(state.url);
    await page.locator(".otk-settings-entry").click();
    await page.locator("input[name=url]").fill(remote.url);
    await page.locator("input[name=label]").fill("Remote agent");
    await page.locator(".otk-settings-content > .otk-form button[type=submit]")
      .click();
    const card = page.locator(
      "[data-settings-sidecar]:not([data-settings-sidecar=local])",
    );
    await card.locator("input[name=username]").fill("tester");
    await card.locator("input[name=password]").fill("wrong");
    await card.locator("button[type=submit]").click();
    const failure = await signInRefusal(card, "Remote agent");
    await page.setViewportSize({ width: 1280, height: 1000 });
    for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
      await state.product("prefs.set", { key: "theme", value: theme });
      await expect(page.locator("html")).toHaveAttribute(
        "data-otk-theme",
        theme,
      );
      await card.scrollIntoViewIfNeeded();
      await info.attach(`fx17-sign-in-${theme}`, {
        body: await page.screenshot({ fullPage: true }),
        contentType: "image/png",
      });
    }
    await failure.getByRole("button", {
      name: "Dismiss notification",
      exact: true,
    })
      .click();
    await expect(failure).toHaveCount(0);
    await card.locator("input[name=password]").fill("secret");
    await expect(card.locator("input[name=password]")).not.toHaveAttribute(
      "aria-invalid",
      "true",
    );
    await card.locator("button[type=submit]").click();
    await expect(
      page.locator(".otk-sidecar-card [data-connection]")
        .getByRole("img", {
          name: /^Connected\..*: connected; agent service connected$/,
        }),
    )
      .toHaveCount(2);
    await page.locator(".otk-view-header button").click();
    await page.locator(
      `[data-server]:not([data-server=local]) .otk-project-open`,
    ).click();
    await page.getByRole("button", { name: "Open right panel", exact: true })
      .click();
    await page.getByRole("complementary", { name: "Right panel", exact: true })
      .getByRole("tab", { name: "Sessions", exact: true }).click();
    await page.locator(`[data-session="${remote.session.id}"]`).click();
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: ["Reply from the second sidecar"],
      target: "remote",
    });
    await promptBox(page).fill("Remote prompt");
    await promptBox(page).press("Enter");
    await expect(page.locator("[data-role=assistant] .otk-text")).toHaveText(
      "Reply from the second sidecar",
    );
    expect(
      await page.evaluate(() =>
        JSON.parse(localStorage.getItem("otk.sidecars")!)
      ),
    ).toEqual([
      expect.objectContaining({ baseUrl: remote.url, label: "Remote agent" }),
    ]);
    await page.reload();
    // PH1: two real uncommitted projects, not an invented global-repository row.
    await expect(page.locator(".otk-project-inbox [data-project]")).toHaveCount(
      2,
    );
    await expect(
      page.locator(
        `[data-server=local][data-project=${JSON.stringify(local.directory)}]`,
      ),
    ).toHaveCount(1);
    await expect(
      page.locator(
        `[data-server]:not([data-server=local])[data-project=${
          JSON.stringify(remote.session.directory)
        }]`,
      ),
    ).toHaveCount(1);
    await expect(page.locator("[data-project-parent]")).toHaveCount(0);
    await expect(page.locator("[data-session]")).toHaveCount(1);
    await expect(page.locator("[data-role=assistant] .otk-text")).toHaveText(
      "Reply from the second sidecar",
    );
  },
);
