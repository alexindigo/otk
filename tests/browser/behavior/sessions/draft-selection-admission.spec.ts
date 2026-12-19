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
