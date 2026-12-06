// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
import type { PromptInput } from "@otk/protocol";
import { expectPrimaryBlocked, send } from "../../pages/primary-action.ts";

for (
  const kind of [
    "missing",
    "none",
    "pending-choice",
    "failed-variant",
    "native-null",
  ] as const
) {
  test.describe(kind, () => {
    test.use({ profile: `contract-composer-${kind}` });
    test(
      `composer.catalog-${kind}`,
      { tag: ["@composer", "@isolated"] },
      async ({ isolatedState: state, page }) => {
        const frames = await wire(page);
        const id = kind === "native-null" ? "opcv1-core" : "tstv1-core";
        await page.goto(`${state.url}/#/local/${id}`);
        const picker = page.locator(".otk-model-picker:not([inert] *)");
        const open = async () => {
          await picker.locator(":scope > button").click();
          await expect(picker.locator(".otk-popover-panel")).toBeVisible();
        };
        const observe = () =>
          state.observe<{ sent: PromptInput[]; calls: number }>();
        const scenario = (action: "fail" | "release" | "succeed") =>
          state.controller.call("scenario", {
            lease: state.lease.lease,
            action,
          });
        if (kind === "none") {
          await expect(page.locator(".otk-prompt-context:not([inert] *)"))
            .toContainText(
              "Default model",
            );
          await expect(picker).toHaveCount(0);
          expect(
            frames.sent.some(({ frame }) => frame.method === "models.list"),
          ).toBe(false);
          return;
        }
        if (kind === "pending-choice") {
          await expect(page.locator(".otk-agent-picker:not([inert] *)"))
            .toBeVisible();
          await expect(page.locator(".otk-composer-agent:not([inert] *)"))
            .toHaveText("Build");
          await expect.poll(async () => (await observe()).calls).toBe(1);
          // Decision 34 and fx-green5's Send-latency requirement: only prompt
          // references join readiness. This plain text references no held model.
          await prompt(page).fill("Capture the choice made during readiness");
          await prompt(page).press("Enter");
          await expect.poll(async () => (await observe()).sent).toHaveLength(1);
          const first = (await observe()).sent[0];
          expect({
            agent: first.agent,
            model: first.model,
            variant: first.variant,
          }).toEqual({ agent: "build", model: undefined, variant: undefined });
          expect(first.parts).toEqual([{
            kind: "text",
            text: "Capture the choice made during readiness",
          }]);
          // No native receipt: the pending entry owns the send under OTK's
          // supplied identity (2.39), so the composer releases the draft.
          await expectPrompt(prompt(page), "");
          await page.locator(".otk-agent-picker > button").click();
          await page.locator('.otk-agent-picker [data-picker-key="review"]')
            .click();
          await expect(page.locator(".otk-composer-agent:not([inert] *)"))
            .toHaveText(
              "Review",
            );
          expect((await observe()).sent).toHaveLength(1);
          await scenario("release");
          await scenario("succeed");
          await prompt(page).fill("Send the later explicit choice");
          await prompt(page).press("Enter");
          await expect.poll(async () => (await observe()).sent).toHaveLength(2);
          const sent = (await observe()).sent[1];
          expect({
            agent: sent.agent,
            model: sent.model,
            variant: sent.variant,
          }).toEqual({
            agent: "review",
            model: { provider: "later", model: "choice" },
            variant: "high",
          });
          expect(sent.parts).toEqual([{
            kind: "text",
            text: "Send the later explicit choice",
          }]);
          expect((await observe()).sent[0]).toEqual(first);
          await expectPrompt(prompt(page), "");
          return;
        }
        if (kind === "native-null") {
          await expect(page.locator(".otk-composer-agent:not([inert] *)"))
            .toHaveText("Build");
          await open();
          await expect(picker.locator("[role=status]")).toHaveText(
            "Loading models...",
          );
          await expect(picker.getByRole("combobox")).toHaveCount(0);
          await expect(picker.getByRole("listbox")).toHaveCount(0);
          await expect(
            page.locator(
              ".otk-variant-picker, .otk-prompt-context > span:not(.otk-popover)",
            ),
          ).toHaveCount(0);
          await page.keyboard.press("Escape");
          await scenario("release");
          await expect(page.locator(".otk-composer-provider:not([inert] *)"))
            .toHaveText(
              "Fixture provider",
            );
          await expect(page.locator(".otk-composer-model-name:not([inert] *)"))
            .toHaveText(
              "Plain model",
            );
          await prompt(page).fill("Send with native absence");
          await prompt(page).press("Enter");
          await expect.poll(async () => (await observe()).sent).toHaveLength(1);
          const sent = (await observe()).sent[0];
          expect(sent.agent).toBe("build");
          expect(sent.model).toEqual({ provider: "fixture", model: "plain" });
          expect(Object.hasOwn(sent, "variant")).toBe(false);
          return;
        }
        if (kind === "failed-variant") {
          await expect(
            page.locator(
              ".otk-prompt-context:not([inert] *) > span:last-child",
            ),
          )
            .toHaveText("High");
          await expect(page.locator(".otk-composer-provider:not([inert] *)"))
            .toHaveText(
              "offline",
            );
        } else {
          await expect(
            page.locator(".otk-composer-model-name:not([inert] *)"),
          ).toHaveText("restored-model");
        }
        await open();
        if (kind === "missing") {
          await expect(picker.locator("[role=status]")).toHaveText(
            "Loading models...",
          );
          await expect(picker.getByRole("combobox")).toHaveCount(0);
          await expect(picker.getByRole("listbox")).toHaveCount(0);
          await expect(picker.locator(":scope > button")).toHaveAccessibleName(
            "Model: disconnected restored-model (Session choice)",
          );
          await expect(picker.locator(".otk-picker-empty")).toHaveCount(0);
          await expect(picker).not.toContainText("unavailable");
          // The loading presentation precedes backend acquisition; reject only
          // after the real listModels consumer has joined this controlled promise.
          await expect.poll(async () => (await observe()).calls).toBe(1);
          await scenario("fail");
        }
        const failure = page.locator(".otk-toast").filter({
          has: page.getByText("Loading models failed", { exact: true }),
        });
        const expectCatalogFailure = async () => {
          await expect(failure).toHaveCount(1);
          await expect(failure).toBeVisible();
          await expect(failure).toHaveAttribute("data-kind", "error");
          const details = failure.getByRole("button", {
            name: "Details",
            exact: true,
          });
          await details.click();
          // 2.188: Details shows the public server cause. These fixture errors
          // are plain exceptions, so their raw messages stay diagnostic-only.
          await expect(
            failure.locator(".otk-toast-details").getByText(
              "The server could not complete the operation (action.rejected).",
              { exact: true },
            ),
          ).toBeVisible();
          await page.keyboard.press("Escape");
        };
        await expect(picker).toContainText("Choices unavailable");
        await expect(picker.getByRole("combobox")).toHaveCount(0);
        await expect(picker.getByRole("listbox")).toHaveCount(0);
        await expect(picker.locator("[role=alert]")).toHaveCount(0);
        await expect(picker).not.toContainText(
          kind === "missing"
            ? "Catalog temporarily unreachable"
            : "Catalog offline",
        );
        await expect(picker.locator(".otk-picker-empty")).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expectCatalogFailure();
        if (kind === "missing") {
          await open();
          await picker.getByRole("button", { name: "Retry", exact: true })
            .click();
          await expect(picker).toContainText(
            "disconnected/restored-model — unavailable",
          );
          await expect(picker.locator("[role=alert]")).toHaveCount(0);
          await page.keyboard.press("Escape");
        }
        await prompt(page).fill(
          kind === "missing"
            ? "Send with restored unavailable identity"
            : "Keep the unknown restored variant",
        );
        await prompt(page).press("Enter");
        await expect.poll(async () => (await observe()).sent).toHaveLength(1);
        const sent = (await observe()).sent[0];
        expect({
          agent: sent.agent,
          model: sent.model,
          ...(kind === "failed-variant" ? { variant: sent.variant } : {}),
        }).toEqual(
          kind === "missing"
            ? {
              agent: "build",
              model: { provider: "disconnected", model: "restored-model" },
            }
            : {
              agent: "review",
              model: { provider: "offline", model: "restored" },
              variant: "high",
            },
        );
        if (kind === "missing") {
          await failure.getByRole("button", {
            name: "Dismiss notification",
            exact: true,
          }).click();
          await expect(failure).toHaveCount(0);
          await open();
          await picker.locator(".otk-picker-status > button").click();
          await expect(failure).toHaveCount(1);
          await expect(picker.locator("[role=alert]")).toHaveCount(0);
          await expect(picker).not.toContainText("Refresh failed");
          await expect(picker.getByRole("combobox")).toHaveCount(0);
          await expect(picker.getByRole("listbox")).toHaveCount(0);
          await page.keyboard.press("Escape");
          await expectCatalogFailure();
          await open();
          await picker.getByRole("button", { name: "Retry", exact: true })
            .click();
          // CodeRabbit #391: Retry settles the status without unmounting its
          // polite live region. The picker still must not render an alert.
          await expect(picker.locator("[role=alert], [role=status]:visible"))
            .toHaveCount(0);
          await expect(picker.locator(".otk-picker-name > span").first())
            .toHaveText("Available model");
          expect((await observe()).calls).toBe(4);
        }
      },
    );
  });
}

test.describe("input-referenced catalog", () => {
  test.use({ profile: "composer-commands" });
  test("composer.catalog-referenced-command-waits-for-choice", {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Referenced command readiness",
    });
    const frames = await wire(page);
    frames.hold((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "commands"
    );
    try {
      await openSession(state, page, session.id);
      await expect.poll(() => frames.held.length).toBeGreaterThan(0);
      const text = "/probe held catalog choice";
      // The argument bypasses autocomplete activation: this is a real Send
      // whose own input references the held command catalog (decision 34).
      await prompt(page).fill(text);
      await send(page).click();
      await expect(page.locator(".otk-prompt")).toHaveAttribute(
        "aria-description",
        "Preparing or sending prompt...",
      );
      await expectPrimaryBlocked(send(page), "Previous message still sending");
      await expectPrompt(prompt(page), text);
      // Prompt-ledger plan, addendum 1: every composer send is a ledger
      // enqueue; a command is one of kind "command".
      const submissions = () =>
        frames.sent.filter(({ frame }) =>
          frame.method === "session.outbox.enqueue"
        );
      expect(submissions()).toHaveLength(0);
      await state.queue(["Referenced command delivered."]);
      frames.release();
      await expect(page.locator("[data-role=assistant] .otk-text"))
        .toHaveText("Referenced command delivered.");
      await expectPrompt(prompt(page), "");
      // D119: on opencode 2.x the command ran without a message ID; it is
      // Started, with no false notice and nothing to check or resend.
      await expect(
        page.locator(".otk-toast").filter({
          hasText: "did not provide a way to confirm its message",
        }),
      ).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Check send" }))
        .toHaveCount(0);
      expect(submissions()).toHaveLength(1);
      expect(submissions()[0].frame.params).toMatchObject({
        sessionID: session.id,
        kind: "command",
        command: "probe",
        arguments: "held catalog choice",
      });
    } finally {
      frames.release();
    }
  });
});
