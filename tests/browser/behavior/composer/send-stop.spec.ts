// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import {
  messages,
  readyChips,
  upload,
  waitingLabel,
} from "../../pages/composer.ts";
import { primarySlot } from "../../pages/primary-action.ts";

async function waitForProvider(state: TestState, prompt: string) {
  await expect.poll(async () => {
    const { requests } = await state.observe<{ requests: unknown[] }>();
    return requests.some((request) => {
      const body = JSON.stringify(request);
      return body.includes(prompt) &&
        !body.includes("Generate a title for this conversation:");
    });
  }).toBe(true);
}

async function invokeStop(
  page: import("@playwright/test").Page,
  via: "button" | "escape" | "slash" | "palette",
) {
  const input = promptBox(page);
  if (via === "button") {
    await page.getByRole("button", { name: "Stop", exact: true }).click();
  } else if (via === "escape") {
    await input.press("Escape");
    await input.press("Escape");
  } else if (via === "slash") {
    await input.fill("/interrupt");
    await expect(
      page.locator(".otk-autocomplete").getByText("/interrupt", {
        exact: true,
      }),
    ).toBeVisible();
    await input.press("Enter");
  } else {
    await page.keyboard.press("Control+k");
    await page.getByText("Interrupt session", { exact: true }).click();
  }
}

for (const activation of ["button", "escape", "slash", "palette"] as const) {
  test(`composer.stop-running-${activation}`, {
    tag: ["@composer", "@messages"],
  }, async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Stop this response",
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const held = await state.queue(["A held reply"], "held");
    const input = promptBox(page);
    await input.fill("Start a response");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const stop = page.locator('button[data-action="stop"]');
    await expect(stop).toHaveAccessibleName("Stop");
    await expect(stop).toBeEnabled();
    await expect(page.locator(`[data-session="${session.id}"]`))
      .toHaveAttribute("data-status", "busy");
    await waitForProvider(state, "Start a response");
    await input.press("Enter");
    expect(
      frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      ),
    )
      .toHaveLength(1);
    expect(frames.sent.filter(({ frame }) => frame.method === "session.abort"))
      .toHaveLength(0);
    await invokeStop(page, activation);
    await expect.poll(() =>
      frames.sent.filter(({ frame }) => frame.method === "session.abort").length
    ).toBeGreaterThan(0);
    await expect.poll(async () =>
      JSON.stringify(await messages(state, session.id))
    )
      .toMatch(/Abort|interrupt/i);
    await state.release(held.gate);
    await expect(page.getByRole("button", { name: "Send", exact: true }))
      .toBeDisabled();
  });
}

for (const activation of ["button", "escape", "slash"] as const) {
  test(
    `composer.stop-recovers-the-shared-queue-in-the-invoking-tab-${activation}`,
    {
      tag: ["@composer", "@messages"],
    },
    async ({ state, page, context }) => {
      const { id } = await state.native<{ id: string }>("/session", "POST", {
        title: "Two-tab Stop custody",
      });
      const other = await context.newPage();
      const text = "Queued in a different tab";
      const row = (tab: typeof page) =>
        tab.locator("[data-role=user]").filter({
          hasText: text,
        });
      const held = await state.queue(["a held reply"], "held");
      try {
        await openSession(state, page, id);
        await promptBox(page).fill("Start the held run");
        await page.getByRole("button", { name: "Send", exact: true }).click();
        await waitForProvider(state, "Start the held run");
        await openSession(state, other, id);
        await promptBox(other).fill(text);
        await promptBox(other).press("Enter");
        for (const tab of [page, other]) {
          await expect(row(tab).getByText(waitingLabel))
            .toBeVisible();
        }
        await invokeStop(page, activation);
        await expectPrompt(promptBox(page), text);
        await expectPrompt(promptBox(other), "");
        await expect(row(other)).toHaveCount(0);
        expect(JSON.stringify(await messages(state, id))).not.toContain(text);
      } finally {
        await state.release(held.gate);
        await other.close();
      }
    },
  );
}

for (const newer of [false, true]) {
  test(
    newer
      ? "composer.stop-merges-unstarted-queue-into-open-draft"
      : "composer.stop-queued-behind-running",
    {
      tag: ["@composer", "@messages"],
    },
    async ({ state, page }) => {
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Queued draft custody",
      });
      const frames = await wire(page);
      await openSession(state, page, session.id);
      const held = await state.queue(["A held reply"], "held");
      const input = promptBox(page);
      const send = page.getByRole("button", { name: "Send", exact: true });
      const stop = page.locator('button[data-action="stop"]');
      await input.fill("Start a response");
      await send.click();
      await expect(page.locator(`[data-session="${session.id}"]`))
        .toHaveAttribute(
          "data-status",
          "busy",
        );
      await waitForProvider(state, "Start a response");
      frames.hold((frame, request) =>
        frame.t === "request.result" && request?.method === "session.prompt"
      );
      await input.fill("Keep this draft after Stop");
      if (!newer) {
        const bytes = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = canvas.height = 16;
          return canvas.toDataURL("image/png").split(",")[1];
        });
        await upload(page, [{
          name: "stop.png",
          mime: "image/png",
          bytes,
        }]);
        await expect(readyChips(page)).toHaveCount(1);
      }
      // D106: all ordinary sends queue during a reply.
      await input.press("Enter");
      await expectPrompt(input, "");
      await expect(input).toBeFocused();
      await expect(stop).toBeEnabled();
      await expect(
        page.locator("[data-role=user]").filter({
          hasText: "Keep this draft after Stop",
        }).getByText(waitingLabel),
      ).toBeVisible();
      expect(JSON.stringify(await messages(state, session.id))).not.toContain(
        "Keep this draft after Stop",
      );
      const queuedIDs = frames.sent.filter(({ frame }) =>
        frame.method === "session.outbox.enqueue" &&
        frame.params?.sessionID === session.id
      ).map(({ frame }) => frame.params!.messageID).slice(1);
      const second = "Keep the second queued prompt after Stop";
      let draftID: string | undefined;
      if (newer) {
        await input.fill(second);
        await input.press("Enter");
        const queued = page.locator("[data-role=user]").filter({
          hasText: second,
        });
        await expect(queued.getByText(waitingLabel)).toBeVisible();
        queuedIDs.push(await queued.getAttribute("data-message"));
        await input.fill("A newer draft");
        // D116/addendum 5: the open draft ID survives; both unstarted IDs are absorbed.
        await expect.poll(async () => {
          draftID = await page.evaluate(() => {
            const records = [
              ...Object.entries(sessionStorage),
              ...Object.entries(localStorage),
            ]
              .filter(([key]) => key.includes('/input/["prompts",'));
            return records.flatMap(([, value]) => JSON.parse(value)[1] ?? [])
              .map(([, fields]: [string, [string, [string, string]][]]) =>
                Object.fromEntries(fields)
              )
              .find((row: Record<string, [string, string]>) =>
                row.phase?.[1] === "draft"
              )?.messageID?.[1];
          });
          return draftID;
        }).toMatch(/^msg_/);
        await input.press("Escape");
        await input.press("Escape");
      } else await stop.click();
      frames.release();
      const combined =
        `A newer draft\n\nKeep this draft after Stop\n\n${second}`;
      await expectPrompt(
        input,
        newer ? combined : "Keep this draft after Stop",
      );
      if (!newer) {
        await expect(readyChips(page)).toHaveCount(1);
        await expect(
          page.locator(".otk-toast").filter({
            hasText: "Stopped before it started.",
          }),
        ).toHaveCount(0);
        await expect(send).toBeFocused();
        await expectPrompt(input, "Keep this draft after Stop");
        await expect(readyChips(page)).toHaveCount(1);
      }
      await expect.poll(async () =>
        JSON.stringify(await state.native(`/session/${session.id}/message`))
      ).not.toContain("Keep this draft after Stop");
      if (newer) {
        expect(
          frames.sent.filter(({ frame }) => frame.method === "session.abort"),
        ).toHaveLength(0);
        await expect(page.locator(`[data-session="${session.id}"]`))
          .toHaveAttribute("data-status", "busy");
        await input.press("Escape");
        await input.press("Escape");
        await expect.poll(() =>
          frames.sent.filter(({ frame }) => frame.method === "session.abort")
            .length
        ).toBe(1);
      }
      await expect.poll(async () =>
        JSON.stringify(await messages(state, session.id))
      )
        .toMatch(/Abort|interrupt/i);
      await state.release(held.gate);
      if (newer) {
        await page.reload();
        await expectPrompt(input, combined);
        for (const id of queuedIDs) {
          await expect(page.locator(`[data-message=${JSON.stringify(id)}]`))
            .toHaveCount(0);
        }
        await state.queue(["Combined input ran once."]);
        await send.click();
        await expect(
          page.getByText("Combined input ran once.", { exact: true }),
        ).toBeVisible();
        const native = (await messages(state, session.id)).filter(({ info }) =>
          info.role === "user"
        );
        expect(native.filter(({ info }) => info.id === draftID)).toHaveLength(
          1,
        );
        expect(native.filter(({ info }) => queuedIDs.includes(info.id)))
          .toHaveLength(0);
      }
    },
  );
}

test(
  "composer.stop-other-client-run",
  { tag: ["@composer", "@messages"] },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Native sender",
    });
    await openSession(state, page, session.id);
    const held = await state.queue(["Other client response"], "held");
    await state.native(`/session/${session.id}/prompt_async`, "POST", {
      parts: [{ type: "text", text: "Prompt from another client" }],
    });
    await waitForProvider(state, "Prompt from another client");
    await page.getByRole("button", { name: "Stop", exact: true }).click();
    await expect.poll(async () =>
      JSON.stringify(await state.native(`/session/${session.id}/message`))
    ).toMatch(/Abort|interrupt/i);
    await state.release(held.gate);
    await expect(page.getByRole("button", { name: "Send", exact: true }))
      .toBeDisabled();
  },
);

test("composer.stop-race-started-during-stop", {
  tag: ["@composer", "@messages"],
}, async ({ state, page }) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Stop during promotion",
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const held = await state.queue(["Held until interrupted"], "held");
  // Hide admission and execution evidence until Stop is waiting for the receipt.
  const input = promptBox(page);
  const send = page.getByRole("button", { name: "Send", exact: true });
  frames.hold((frame, request) =>
    request?.method === "session.outbox.enqueue" || frame.t === "content" ||
    frame.t.startsWith("inbox.")
  );
  await input.fill("Prompt that starts during Stop");
  await send.click();
  await waitForProvider(state, "Prompt that starts during Stop");
  const stop = page.getByRole("button", { name: "Stop", exact: true });
  await stop.click();
  await expect(stop).toHaveAttribute("aria-busy", "true");
  frames.release();
  await expect.poll(async () =>
    JSON.stringify(await messages(state, session.id))
  )
    .toMatch(/Abort|interrupt/i);
  await state.release(held.gate);
  await expect(send).toBeDisabled();
  await expectPrompt(input, "");
  await expect(page.getByRole("button", { name: "Recover draft" })).toHaveCount(
    0,
  );
  expect(
    (await messages(state, session.id)).filter(({ info }) =>
      info.role === "user"
    ),
  )
    .toHaveLength(1);
});

test(
  "composer.stop-reconnect",
  { tag: ["@composer", "@messages"] },
  async ({ state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Reconnect during Send",
    });
    const frames = await wire(page);
    await openSession(state, page, session.id);
    const held = await state.queue(["Finish once reconnected"], "held");
    frames.hold((frame, request) =>
      request?.method === "session.outbox.enqueue" || frame.t === "content" ||
      frame.t.startsWith("inbox.")
    );
    await promptBox(page).fill("Held across reconnect");
    const send = page.getByRole("button", { name: "Send", exact: true });
    await send.click();
    const stop = page.getByRole("button", { name: "Stop", exact: true });
    await expect(stop).toBeEnabled();
    await waitForProvider(state, "Held across reconnect");
    await page.context().setOffline(true);
    frames.close();
    await expect(stop).toBeDisabled();
    await expect(stop).toHaveAccessibleDescription(/Reconnect to stop$/);
    frames.held.splice(0); // Do not replay frames into the closed socket.
    frames.release();
    await page.context().setOffline(false);
    await expect(stop).toBeEnabled();
    await state.release(held.gate);
    await expect(send).toBeDisabled();
  },
);

isolatedTest.describe("native sends with held receipts", () => {
  isolatedTest.use({ profile: "composer-submission" });
  for (const mode of ["slash", "shell"] as const) {
    isolatedTest(`composer.stop-while-rpc-held-${mode}`, {
      tag: ["@composer", "@messages", "@isolated"],
    }, async ({ isolatedState: state, page }) => {
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: `Held ${mode}`,
      });
      const frames = await wire(page);
      await openSession(state, page, session.id);
      const input = promptBox(page);
      const send = page.getByRole("button", { name: "Send", exact: true });
      const stop = page.getByRole("button", { name: "Stop", exact: true });
      // Prompt-ledger plan, addendum 1: the send is a ledger enqueue of its
      // kind; holding its receipt holds the browser's Send.
      const kind = mode === "shell" ? "shell" : "command";
      const ours = (frame?: import("../../fixtures/wire.ts").Frame) =>
        frame?.method === "session.outbox.enqueue" &&
        (frame.params as { kind?: string } | undefined)?.kind === kind;
      const v2 = state.controller.info!.version.startsWith("2.");
      const held = mode === "slash"
        ? await state.queue(["Probe response"], "held")
        : undefined;
      const command = `sleep ${v2 ? 4 : 60}; printf 'STOP-SHELL-FINISHED'`;
      if (mode === "shell") await input.press("!");
      await input.fill(mode === "slash" ? "/probe stop" : command);
      const box = await primarySlot(send);
      frames.hold((frame, request) => ours(request) || frame.t === "content");
      await send.click();
      await expect(stop).toBeEnabled();
      await expect(input).toBeFocused();
      await expect(send).toHaveCount(0);
      expect(await primarySlot(stop)).toEqual(box);
      await expect.poll(() => frames.sent.some(({ frame }) => ours(frame)))
        .toBe(true);
      // Native command execution can finish before the command RPC returns.
      // Only release the provider, not the reply frame held by the browser.
      if (held) await state.release(held.gate);
      if (mode === "shell" && !v2) {
        // V1 returns the receipt when the process finishes, not on spawn.
        await expect.poll(async () =>
          (await messages(state, session.id)).flatMap(({ parts }) => parts)
            .some(({ tool, state }) =>
              tool === "bash" && state?.status === "running"
            )
        ).toBe(true);
      } else {
        await expect.poll(() =>
          frames.held.some(({ request, frame }) =>
            ours(request) && frame.t === "request.result"
          )
        ).toBe(true);
      }
      await expect(stop).toBeEnabled();
      await expect(input).toBeFocused();
      if (mode === "shell") await stop.click();
      frames.release();
      if (held) {
        // The command runs once and its reply shows; OTK no longer holds a
        // request that would end only after it ran (addendum 1).
        await expect(
          page.locator("[data-role=assistant] .otk-text").filter({
            hasText: "Probe response",
          }),
        ).toBeVisible({ timeout: 30_000 });
        expect(frames.sent.filter(({ frame }) => ours(frame))).toHaveLength(1);
      }
      if (!held) {
        await expect.poll(async () => {
          const rows = await messages(state, session.id);
          // Prompt-ledger plan, addendum 1: OTK no longer holds the shell's
          // request, so Stop interrupts the running shell on both lanes.
          // V2 records the background process separately from V1's bash tool.
          if (v2) {
            return !/"output":"STOP-SHELL-FINISHED/.test(
              JSON.stringify(rows),
            ) && /STOP-SHELL-FINISHED/.test(JSON.stringify(rows));
          }
          const shell = rows.flatMap(({ parts }) => parts).find(({ tool }) =>
            tool === "bash"
          );
          return !!shell?.state &&
            ["completed", "error"].includes(shell.state.status) &&
            !/"output":"STOP-SHELL-FINISHED/.test(JSON.stringify(shell));
        }).toBe(true);
        if (v2) {
          // The interrupted shell is shown as cancelled, never finished.
          await expect(
            page.getByRole("button", { name: "Shell: Command cancelled" })
              .first(),
          ).toBeVisible();
        }
        expect(frames.sent.filter(({ frame }) => ours(frame))).toHaveLength(1);
        await expect(page.locator(`[data-session="${session.id}"]`))
          .toHaveAttribute("data-status", "idle");
        await expectPrompt(input, "");
        await expect(send).toBeDisabled();
      }
    });
  }
});
