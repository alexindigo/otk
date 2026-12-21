// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { messages, prompt, reply } from "../../pages/composer.ts";

test.use({ profile: "composer-pickers" });

async function chooseModel(page: Page, label: string) {
  await page.locator(".otk-model-trigger:not([inert] *)").click();
  await page.getByRole("combobox", { name: "Search models..." }).fill(label);
  await page.getByRole("listbox", { name: "Choose model" })
    .getByText(label, { exact: true }).click();
}

async function sendAndCheckReply(
  state: TestState,
  page: Page,
  sessionID: string,
  text: string,
  response: string,
) {
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    target: "selected",
    chunks: [response],
  });
  await prompt(page).fill(text);
  await prompt(page).press("Enter");
  await reply(state, page, sessionID, response);
  return (await messages(state, sessionID)).find((row) =>
    row.info.role === "assistant" &&
    row.parts.some((part) => part.text === response)
  )?.info.model;
}

async function switchRows(state: TestState, sessionID: string) {
  const page = await state.product("session.messages", { sessionID });
  if (!("items" in page)) {
    throw new Error("Transcript read was superseded");
  }
  return page.items.filter((row) =>
    row.source?.kind.endsWith("/model-switched")
  ).map(({ id }) => id);
}

test("sessions.admitted-draft-choice-does-not-switch-a-returned-session", {
  tag: ["@sessions", "@composer", "@isolated"],
}, async ({ isolatedState: state, browser, page }, info) => {
  test.skip(!info.project.name.startsWith("oc-2."), "Requires V2 switch rows");
  const target = await state.native<{ id: string }>("/session", "POST", {
    title: "Shared conversation",
  });
  const other = await state.native<{ id: string }>("/session", "POST", {
    title: "Another conversation",
  });
  const frames = await wire(page);
  await openSession(state, page, target.id);
  await chooseModel(page, "Scripted with variants");
  expect(
    await sendAndCheckReply(
      state,
      page,
      target.id,
      "Apply model B",
      "Model B answered Tab A",
    ),
  ).toMatchObject({ providerID: "fake2", modelID: "scripted" });
  expect(
    frames.sent.find(({ frame }) => frame.method === "session.outbox.enqueue")
      ?.frame.params?.selectionEdits,
  ).toContain("model");
  await openSession(state, page, other.id);

  const second = await (await state.newContext(browser)).newPage();
  await openSession(state, second, target.id);
  await chooseModel(second, "Plain model");
  expect(
    await sendAndCheckReply(
      state,
      second,
      target.id,
      "Apply model A from a different client",
      "Model A answered Tab B",
    ),
  ).toMatchObject({ providerID: "fake2", modelID: "plain" });
  const priorSwitches = await switchRows(state, target.id);
  expect(priorSwitches).toHaveLength(2);

  await openSession(state, page, target.id);
  const model = await sendAndCheckReply(
    state,
    page,
    target.id,
    "Send plain text without opening the model picker",
    "The returned tab received a reply",
  );
  const last = frames.sent.filter(({ frame }) =>
    frame.method === "session.outbox.enqueue"
  ).at(-1)?.frame.params;
  expect.soft(last?.selectionEdits).toEqual([]);
  const laterSwitches = await switchRows(state, target.id);
  const switchToA = laterSwitches.indexOf(priorSwitches[1]);
  expect(switchToA).toBeGreaterThanOrEqual(0);
  expect.soft(laterSwitches.slice(switchToA + 1)).toEqual([]);
  expect(model).toMatchObject({ providerID: "fake2", modelID: "plain" });
});

/** Every model label the composer's model box shows from now on, in order. */
async function recordModelLabels(page: Page) {
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(globalThis, { __otkModelLabels: seen });
    const read = () => {
      const label = Array.from(document.querySelectorAll(".otk-model-trigger"))
        .find((trigger) => !trigger.closest("[inert]"))
        ?.querySelector(".otk-composer-model")?.textContent ?? "";
      if (seen.at(-1) !== label) seen.push(label);
    };
    read();
    new MutationObserver(read).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  return () =>
    page.evaluate(() =>
      (globalThis as unknown as { __otkModelLabels: string[] })
        .__otkModelLabels
    );
}

const modelBox = (page: Page) =>
  page.locator(".otk-model-trigger:not([inert] *) .otk-composer-model-name");

test(
  "sessions.send-after-revert-keeps-the-live-model-over-a-surviving-switch-row",
  {
    tag: ["@sessions", "@composer", "@isolated"],
  },
  async ({ isolatedState: state, page }, info) => {
    test.skip(
      !info.project.name.startsWith("oc-2."),
      "Requires V2 switch rows",
    );
    const target = await state.native<{ id: string }>("/session", "POST", {
      title: "Revert, switch and send",
    });
    await openSession(state, page, target.id);
    await chooseModel(page, "Scripted with variants");
    await sendAndCheckReply(
      state,
      page,
      target.id,
      "First on the earlier model",
      "Earlier model answered first",
    );
    await sendAndCheckReply(
      state,
      page,
      target.id,
      "Second on the earlier model",
      "Earlier model answered second",
    );
    const earlier = await switchRows(state, target.id);
    expect(earlier).toHaveLength(1);

    // Stage a revert of the second turn, then choose another model and send.
    const second = page.locator(".otk-user-bubble").nth(1);
    await second.focus();
    await second.locator("..").locator('[data-message-command="prompt.revert"]')
      .click();
    await page.getByRole("button", { name: "Confirm revert", exact: true })
      .click();
    await expect(page.locator(".otk-revert-group")).toBeVisible();
    await chooseModel(page, "Plain model");
    await expect(modelBox(page)).toHaveText("Plain model");
    const labels = await recordModelLabels(page);
    // The first reply step is held, so the new prompt stays unanswered while
    // its promotion and history repairs reach the browser.
    const { gate } = await state.controller.call("queueScript", {
      lease: state.lease.lease,
      target: "selected",
      gate: "held-start",
      chunks: ["The later model answered"],
    }) as { gate: string };
    await prompt(page).fill("After the revert on the later model");
    await prompt(page).press("Enter");
    await expect.poll(async () =>
      (await state.product("session.get", { sessionID: target.id })).revert
    ).toBeUndefined();
    // The revert commit deleted the later switch row; only the earlier one
    // survives while native runs the later model.
    await expect.poll(() => switchRows(state, target.id)).toEqual(earlier);
    await expect.poll(async () => {
      const page = await state.product("session.messages", {
        sessionID: target.id,
      });
      return "items" in page
        ? page.items.filter((row) => row.role === "user").at(-1)?.model
        : undefined;
    }).toEqual({ provider: "fake2", model: "plain" });
    await expect(modelBox(page)).toHaveText("Plain model");
    await state.controller.call("releaseGate", {
      lease: state.lease.lease,
      gate,
    });
    await reply(state, page, target.id, "The later model answered");
    // The provider's own request log shows which model native ran. The
    // native message fixture attributes a reply to the surviving switch row,
    // which this revert deliberately leaves stale.
    const ran = (await state.observe<
      { selectedRequests: { model?: string; messages?: unknown }[] }
    >()).selectedRequests.filter((request) =>
      JSON.stringify(request.messages).includes(
        "After the revert on the later model",
      )
    ).map((request) => request.model);
    expect(ran).toEqual(["plain"]);
    await expect(modelBox(page)).toHaveText("Plain model");
    expect(
      (await labels()).filter((label) =>
        label.includes("Scripted with variants")
      ),
    ).toEqual([]);
  },
);

test("sessions.waiting-selection-shows-in-another-tab-and-after-reload", {
  tag: ["@sessions", "@composer", "@isolated"],
}, async ({ isolatedState: state, browser, page }, info) => {
  test.skip(
    !info.project.name.startsWith("oc-2."),
    "Requires a native selection that waits for idle",
  );
  const target = await state.native<{ id: string }>("/session", "POST", {
    title: "Waiting selection",
  });
  const frames = await wire(page);
  await openSession(state, page, target.id);
  await chooseModel(page, "Scripted with variants");
  await sendAndCheckReply(
    state,
    page,
    target.id,
    "Settle the earlier model",
    "Earlier model settled",
  );
  // A held reply keeps the session busy, so the next Send's model change
  // waits in the ledger for idle.
  const { gate } = await state.controller.call("queueScript", {
    lease: state.lease.lease,
    target: "selected",
    gate: "held",
    chunks: ["Busy reply finished"],
  }) as { gate: string };
  await prompt(page).fill("Keep the session busy");
  await prompt(page).press("Enter");
  await expect(page.locator(`[data-session="${target.id}"]`))
    .toHaveAttribute("data-status", "busy");
  await chooseModel(page, "Plain model");
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    target: "selected",
    chunks: ["The later model answered"],
  });
  await prompt(page).fill("Switch once the reply ends");
  await prompt(page).press("Enter");
  const switching = () =>
    frames.sent.filter(({ frame }) => frame.method === "session.outbox.enqueue")
      .at(-1)?.frame.params?.messageID as string | undefined;
  await expect.poll(async () => {
    const messageID = switching();
    return messageID &&
      (await state.product("session.outbox.status", {
        sessionID: target.id,
        messageID,
      }))?.state;
  }).toEqual({ phase: "waiting", reason: "selection-change" });
  await expect(modelBox(page)).toHaveText("Plain model");

  const other = await (await state.newContext(browser)).newPage();
  await openSession(state, other, target.id);
  await expect(modelBox(other)).toHaveText("Plain model");
  await page.reload();
  await expect(modelBox(page)).toHaveText("Plain model");

  await state.controller.call("releaseGate", {
    lease: state.lease.lease,
    gate,
  });
  await reply(state, page, target.id, "The later model answered");
  const answered = (await messages(state, target.id)).find((row) =>
    row.info.role === "assistant" &&
    row.parts.some((part) => part.text === "The later model answered")
  )?.info.model;
  expect(answered).toMatchObject({ providerID: "fake2", modelID: "plain" });
  await expect(modelBox(page)).toHaveText("Plain model");
  await expect(modelBox(other)).toHaveText("Plain model");
});
