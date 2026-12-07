// SPDX-License-Identifier: LGPL-3.0-only
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { sessionContext } from "../../pages/sessions.ts";
import { badge, focusNotifications } from "../../pages/notifications.ts";

test.use({ profile: "isolated" });
test(
  "attention.failure-burst-native-keeps-one-group-and-does-not-invent-input",
  {
    tag: ["@attention", "@sessions", "@transport"],
  },
  async ({ isolatedState: state, page }, info) => {
    const traffic = await wire(page);
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Failure owner fixture",
    });
    await openSession(state, page, session.id);
    // Settle the initial visit before inducing failures in the rename operation.
    await expect.poll(() => {
      const key = traffic.sent.find(({ frame }) =>
        frame.method === "sessions.seen" &&
        frame.params?.sessionID === session.id
      )?.frame.ref?.key;
      return !!key &&
        traffic.received.some((frame) =>
          frame.t === "request.result" && frame.ref?.key === key &&
          (frame.outcome as { ok: boolean }).ok
        );
    }).toBe(true);
    await focusNotifications(page);
    const target = `[data-session="${session.id}"]`;
    const row = page.locator(target);
    const title = row.locator(".otk-sidebar-title-text");
    const editor = page.getByRole("textbox", {
      name: "Rename session",
      exact: true,
    });
    const entry = page.locator('.otk-toast[data-kind="error"]').filter({
      hasText: "Renaming session",
    });
    // Join the Sessions list read and capture the live row before deletion.
    await sessionContext(page, target, "session.rename");
    await expect(editor).toBeEditable();
    // Delay real authoritative deletion publication, not requests or native results.
    // This reproduces acting from an older rendered view of a real native session.
    traffic.hold((frame) =>
      ![
        "request.accepted",
        "request.progress",
        "request.result",
        "request.rejected",
        "prefs",
        "ping",
      ].includes(frame.t)
    );
    try {
      await state.native(`/session/${session.id}`, "DELETE");
      for (let n = 1; n <= 22; n++) {
        // Issue 2.122: rejection restores the confirmed title, not the editor.
        // Retry via the same explicit row command, after the last result settles.
        if (n > 1) await sessionContext(page, target, "session.rename");
        await expect(editor).toBeEditable();
        const errorID = await editor.getAttribute("aria-describedby");
        expect(errorID).toBeTruthy();
        await editor.fill(`Rejected rename ${n}`);
        await editor.press("Enter");
        await expect(editor).toHaveCount(0);
        await expect(entry).toHaveCount(1);
        await expect(entry).toContainText("Renaming session");
        if (n > 1) await expect(entry).toContainText(`${n} identical failures`);
        await expect(row.getByRole("alert")).toHaveCount(0);
        await expect(title.locator(".otk-rename-pending")).toHaveCount(0);
        await expect(title).toHaveText("Failure owner fixture");
      }
      await expect(row.locator(".otk-failure-content")).toHaveCount(0);
      await expect(entry).toContainText(/not found|no longer available/);
      await expect(entry.getByRole("button", { name: "Retry", exact: true }))
        .toHaveCount(0);
      const dismiss = entry.getByRole("button", {
        name: "Dismiss notification",
        exact: true,
      });
      await expect(dismiss).toHaveCount(1);
      await expect(dismiss).toBeInViewport();
      await expect(
        page.locator(".otk-operation-feedback").filter({
          hasText: "Renaming session",
        }),
      ).toHaveCount(0);
      await expect(page.locator(".otk-toast")).toHaveCount(1);
      await expect(page.getByRole("img", { name: "Needs you", exact: true }))
        .toHaveCount(0);
      await badge(page, 0);
      await expect(page.locator(".otk-toasts-more")).toHaveCount(0);
      const keys = new Set(
        traffic.sent.filter((item) => item.frame.method === "session.rename")
          .map((item) => item.frame.ref!.key),
      );
      expect(keys.size).toBe(22);
      const failures = traffic.received.filter((frame) =>
        keys.has(frame.ref?.key ?? "") && frame.t === "request.result" &&
        !(frame.outcome as { ok: boolean }).ok
      );
      expect(new Set(failures.map((frame) => frame.ref!.key)).size).toBe(22);
      expect(
        new Set(
          failures.map((frame) =>
            (frame.outcome as { error: { diagnosticID: string } }).error
              .diagnosticID
          ),
        ).size,
      ).toBe(22);
      for (const theme of ["otk-dark", "otk-light", "otk-light-stone"]) {
        await state.product("prefs.set", { key: "theme", value: theme });
        await expect(page.locator("html")).toHaveAttribute(
          "data-otk-theme",
          theme,
        );
        await info.attach(`failure-group-${theme}`, {
          body: await page.screenshot({ fullPage: true }),
          contentType: "image/png",
        });
      }
    } finally {
      traffic.release();
    }
  },
);
