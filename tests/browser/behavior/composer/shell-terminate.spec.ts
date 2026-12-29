// SPDX-License-Identifier: LGPL-3.0-only
import type { EntityState, InboxSnapshot } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { send, stop } from "../../pages/primary-action.ts";
import { revealTool, shellRun } from "../../pages/transcript.ts";

test.use({ profile: "messages-tools" });

function entityValues(frames: readonly Frame[]): EntityState[] {
  const values = new Map<string, EntityState>();
  for (const frame of frames) {
    if (frame.t === "inbox.snapshot") {
      values.clear();
      for (
        const [key, value] of Object.entries(
          (frame.inbox as InboxSnapshot).entities ?? {},
        )
      ) values.set(key, value);
    }
    if (frame.t === "inbox.patch") {
      for (
        const op of frame.ops as Array<
          { op: string; value?: EntityState; key?: string }
        >
      ) {
        if (op.op === "entity.upsert" && op.value) {
          values.set(`${op.value.kind}:${op.value.id}`, op.value);
        }
        if (op.op === "entity.remove" && op.key) values.delete(op.key);
      }
    }
  }
  return [...values.values()];
}

test("composer.shells.terminate-one-native-job", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const v2 = state.controller.info!.version.startsWith("2.");
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Shell job owner",
  });
  const task = await state.product("tasks.create", {
    directory: state.directory,
    name: "Shell job task",
    sessions: [session.id],
  });
  const frames = await wire(page);
  await openSession(state, page, session.id);
  const tab = page.locator(`[data-tab="${task.id}"]`);
  const sidebar = page.getByRole("navigation", { name: "Task sessions" })
    .getByRole("link", { name: "Shell job owner", exact: true });
  const project = page.locator(
    `.otk-project-row[data-project=${JSON.stringify(state.directory)}]`,
  );
  const run = project.getByTitle(/^Working(?:, just started| for .+)$/);
  async function lamps(working: boolean) {
    for (const surface of [tab, sidebar, project]) {
      const lamp = surface.locator(".otk-status-light");
      await expect(lamp).toBeAttached();
      if (working) await expect(lamp).toHaveAttribute("data-state", "working");
      else await expect(lamp).not.toHaveAttribute("data-state", "working");
    }
    if (working && v2) await expect(run).toBeAttached();
    if (!working) await expect(run).toHaveCount(0);
  }
  const sessionWork = () =>
    entityValues(frames.received)
      .find((entity) => entity.kind === "session" && entity.id === session.id);
  const settled = () => {
    const value = sessionWork();
    return !!value && value.state !== "working" &&
      value.evidence?.work === false && value.runStartedAt === undefined;
  };
  const command = "printf 'shell-job-started\\n'; exec sleep 90";
  await state.controller.call("queueScript", {
    lease: state.lease.lease,
    chunks: [],
    tool: {
      name: "bash",
      input: {
        command,
        description: "Run the long shell job",
        ...(v2 ? { background: true } : {}),
      },
    },
  });
  const continuation = v2
    ? await (async () => {
      await state.queue(["The agent can continue."]);
      return await state.queue(["Shell result received."], "held");
    })()
    : undefined;
  await state.native(`/session/${session.id}/prompt_async`, "POST", {
    parts: [{ type: "text", text: "Start a shell job" }],
  });

  const pill = page.getByRole("button", { name: "Running work: 1 shell" });
  const list = page.getByRole("list", { name: "Running shells" });
  if (!v2) {
    // V1's agent shell is a tool inside the turn, not a separately managed job.
    await revealTool(page, shellRun(state, "running"));
    await expect(page.locator(shellRun(state, "running"))).toBeVisible();
    await expect(pill).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Terminate / }))
      .toHaveCount(0);
    await expect(stop(page)).toHaveAccessibleName("Stop");
    await lamps(true);
    await stop(page).click();
    await expect(stop(page)).toHaveCount(0);
    await expect(send(page)).toHaveAccessibleName("Send");
    await expect.poll(settled).toBe(true);
    await lamps(false);
    frames.received.length = 0;
    await page.reload();
    await expect(send(page)).toHaveAccessibleName("Send");
    await expect.poll(settled).toBe(true);
    await lamps(false);
    return;
  }

  await expect(page.getByText("The agent can continue.", { exact: true }))
    .toBeVisible();
  await expect(send(page)).toHaveAccessibleName("Send");
  await lamps(true);
  await pill.click();
  const row = list.getByRole("listitem");
  await expect(row).toHaveCount(1);
  const terminate = row.getByRole("button", { name: `Terminate ${command}` });
  await expect(terminate).toBeVisible();
  await expect(terminate).toHaveAccessibleDescription(/Running .* - stop it/);
  const shellID = (await row.getAttribute("data-running-work"))!.slice(
    "shell/".length,
  );
  await terminate.focus();
  await terminate.press("Enter");
  await expect.poll(() =>
    frames.sent.filter(({ frame }) => frame.method === "shell.terminate").map(
      ({ frame }) => frame.params,
    )
  ).toEqual([{ sessionID: session.id, shellID }]);
  await expect(row).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(pill).toHaveCount(0);
  await expect(page.locator(".otk-composer-activity")).toBeFocused();
  await expect.poll(() => sessionWork()?.evidence?.nativeRun).toBe(true);
  await expect.poll(() => sessionWork()?.evidence?.workIDs?.includes(shellID))
    .toBe(false);
  await lamps(true);
  await state.release(continuation!.gate);
  await expect(page.getByText("Shell result received.", { exact: true }))
    .toBeVisible();
  await expect.poll(settled).toBe(true);
  await lamps(false);
  await expect(send(page)).toHaveAccessibleName("Send");
  expect(
    await state.product("shell.terminate", { sessionID: session.id, shellID }),
  )
    .toEqual({ state: "already-ended" });
  expect(frames.sent.some(({ frame }) => frame.method === "session.abort"))
    .toBe(false);
});
