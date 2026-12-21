// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { receivedPrompt } from "../../fixtures/provider.ts";
import { newSessionInTask, seedSessionTask } from "../../pages/crumbs.ts";

test("transport.created-before-index", {
  tag: ["@transport", "@readiness"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "Existing project",
  });
  const task = await seedSessionTask(state, seed.id, "Existing task");
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  const start = frames.sent.length;
  const input = promptBox(page);
  const seedDraft = "Keep this draft in the existing session";
  await input.fill(seedDraft);
  let holdDestination = true;
  frames.hold((frame, request) =>
    frame.t === "index.patch" || frame.t === "index.snapshot" ||
    holdDestination && frame.t === "request.result" &&
      request?.method === "tasks.destination" &&
      !!request.params?.sessionID && request.params.sessionID !== seed.id
  );
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  const prompt = "Show the scripted markdown before index delivery";
  await state.queue([
    "# Streaming\n\n",
    "An incremental reply.\n\n",
    "- first\n- second\n\n",
    "```ts\nconst otk = 1;\n```\n",
  ]);
  await input.fill(prompt);
  await input.press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(page).not.toHaveURL(new RegExp(`${seed.id}$`));
  const id = new URL(page.url()).hash.split("/").at(-1)!;
  const heldDestination = () =>
    frames.held.find(({ request }) =>
      request?.method === "tasks.destination" &&
      request.params?.sessionID === id
    );
  await expect.poll(heldDestination).toBeDefined();

  // Replay only the destination's original frame; index delivery stays held.
  holdDestination = false;
  const destination = heldDestination()!;
  frames.held.splice(frames.held.indexOf(destination), 1);
  destination.deliver();
  await expectPrompt(input, "");

  await expect(page.locator(".otk-text pre")).toHaveText("const otk = 1;\n");
  await expect.poll(async () =>
    receivedPrompt(
      (await state.observe<{ requests: unknown[] }>()).requests,
      prompt,
    )
  ).toBe(true);
  expect(
    frames.sent.slice(start).filter(({ frame }) =>
      frame.method === "tasks.promote"
    ),
  ).toHaveLength(0);
  expect(frames.held.length).toBeGreaterThan(0);
  await expect(page.locator(`[data-session="${id}"]`)).toHaveCount(0);
  await expect(page.locator(".otk-prompt [role=alert]")).toHaveCount(0);
  // New session in this task joins that exact task before sending, without
  // making another task or promoting the route as a side effect of Send.
  const requests = frames.sent.slice(start).map(({ frame }) => frame);
  expect(requests.filter((frame) => frame.method === "tasks.createSession"))
    .toEqual([expect.objectContaining({
      params: expect.objectContaining({ taskID: task.id }),
    })]);
  expect(requests.filter((frame) => frame.method === "session.outbox.enqueue"))
    .toEqual([expect.objectContaining({
      params: expect.objectContaining({ sessionID: id }),
    })]);
  expect(requests.filter((frame) => frame.method === "tasks.create"))
    .toHaveLength(0);
  expect(
    (await state.product("tasks.list", { directory: state.directory }))
      .find(({ id }) => id === task.id)?.sessions,
  ).toContain(id);
  frames.release();
  await expect(page.locator(`[data-session="${id}"]`)).toHaveAttribute(
    "data-status",
    "idle",
  );
  await expect(page.locator(`[data-crumb="${id}"]`)).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(page.locator(".otk-text pre")).toContainText("const otk = 1;");
  await openSession(state, page, seed.id);
  await expectPrompt(input, seedDraft);
});

test("transport.new-session-held-loads", {
  tag: ["@transport", "@readiness", "@menus", "@composer"],
}, async ({ state, page }) => {
  const seed = await state.native<{ id: string }>("/session", "POST", {
    title: "New-session readiness",
  });
  const task = await seedSessionTask(state, seed.id, "Readiness task");
  const frames = await wire(page);
  await openSession(state, page, seed.id);
  let holdPlacement = false;
  const hold = () =>
    frames.hold((frame, request) =>
      frame.t === "index.patch" || frame.t === "index.snapshot" ||
      // Q5 publishes the coordinated page before its terminal result; both
      // deliveries must be held to preserve this missing-metadata setup.
      frame.t === "load.chunk" &&
        (frame.data as { kind?: string } | undefined)?.kind ===
          "message-page" ||
      frame.t === "request.result" &&
        (request?.method === "question.list" ||
          request?.method === "session.messages" ||
          holdPlacement && request?.method === "tasks.createSession")
    );
  for (const mode of ["slash", "palette pointer", "palette keyboard"]) {
    const before = frames.sent.filter(({ frame }) =>
      frame.method === "tasks.createSession"
    ).length;
    const previous = page.url();
    hold();
    await newSessionInTask(page).click();
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await state.queue(["ok"]);
    await promptBox(page).fill(`First for ${mode}`);
    await promptBox(page).press("Enter");
    await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
    await expect(page).not.toHaveURL(previous);
    const pending = page.url(),
      pendingID = new URL(pending).hash.split("/").at(-1)!;
    await expect.poll(() =>
      frames.held.some(({ request }) =>
        request?.method === "session.messages" &&
        request.params?.sessionID === pendingID
      )
    ).toBe(true);
    const input = promptBox(page);
    if (mode === "slash") {
      await input.fill("/new");
      await expect(page.locator(".otk-autocomplete")).toContainText("/new");
      await input.press("Enter");
    } else {
      await page.keyboard.press("Control+k");
      await expect(page.getByRole("dialog", { name: "Commands", exact: true }))
        .toBeVisible();
      await page.locator("input[name=command-search]").fill("New session");
      if (mode === "palette pointer") {
        await page.locator('[data-command="session.new"]').click();
      } else await page.keyboard.press("Enter");
    }
    await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
    await state.queue(["ok"]);
    await input.fill(`Second for ${mode}`);
    await input.press("Enter");
    await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
    await expect(page).not.toHaveURL(pending);
    const creates = frames.sent.filter(({ frame }) =>
      frame.method === "tasks.createSession"
    );
    expect(creates).toHaveLength(before + 2);
    expect(creates.at(-1)!.frame.params).toMatchObject({
      taskID: task.id,
    });
    expect(
      frames.sent.filter(({ frame }) =>
        frame.method === "session.get" && frame.params?.sessionID === pendingID
      ),
    ).toHaveLength(0);
    expect(frames.held.length).toBeGreaterThanOrEqual(2);
    await expect(page.locator(".otk-prompt [role=alert]")).toHaveCount(0);
    frames.release();
    await expect(page.getByRole("region", { name: "Transcript", exact: true }))
      .toHaveAttribute("aria-busy", "false");
  }
  expect(await state.native<unknown[]>("/session")).toHaveLength(7);
  const before = frames.sent.filter(({ frame }) =>
    frame.method === "tasks.createSession"
  ).length;
  const previous = page.url();
  hold();
  await newSessionInTask(page).click();
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  await state.queue(["ok"]);
  await promptBox(page).fill("Before held placement");
  await promptBox(page).press("Enter");
  await expect(page).toHaveURL(/#\/local\/(?!.*\/new\/)/);
  await expect(page).not.toHaveURL(previous);
  await expect.poll(() => frames.held.length).toBeGreaterThanOrEqual(2);
  await promptBox(page).fill("/new");
  await expect(page.locator(".otk-autocomplete")).toContainText("/new");
  await promptBox(page).press("Enter");
  await expect(page).toHaveURL(/#project\/.+\/new\/.+/);
  holdPlacement = true;
  await state.queue(["ok"]);
  await promptBox(page).fill("Held placement prompt");
  await promptBox(page).press("Enter");
  await expect.poll(() =>
    frames.held.filter(({ request }) =>
      request?.method === "tasks.createSession"
    ).length
  ).toBe(1);
  // The later route belongs to a fresh document; replaying the old socket cannot steal it.
  await page.goto(`${state.url}/#/local/${seed.id}`);
  await expect(promptBox(page)).toBeAttached();
  await promptBox(page).fill(
    "Keep the newer session draft",
  );
  holdPlacement = false;
  frames.release();
  await expect(page).toHaveURL(new RegExp(`${seed.id}$`));
  await expectPrompt(promptBox(page), "Keep the newer session draft");
  expect(
    frames.sent.filter(({ frame }) => frame.method === "tasks.createSession"),
  )
    .toHaveLength(before + 2);
  expect(await state.native<unknown[]>("/session")).toHaveLength(9);
});
