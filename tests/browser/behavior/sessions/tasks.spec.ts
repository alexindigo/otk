// SPDX-License-Identifier: LGPL-3.0-only
import { appendFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Page } from "@playwright/test";
import type { RequestEvent, RequestRef, ServerFrame } from "@otk/protocol";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import {
  openWork,
  prompt,
  revealAcquired,
  sessionStatus,
} from "../../pages/transcript.ts";
import { send } from "../../pages/primary-action.ts";

test.use({ profile: "sessions-tasks" });
test("sessions.real-task-progress-helper-parent-history-and-draft", {
  tag: ["@sessions", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  test.setTimeout(120_000);
  await state.product("prefs.set", { key: "expandDelegation", value: true });
  const root = await state.native<{ id: string }>("/session", "POST", {
    title: "Subagents",
  });
  await page.setViewportSize({ width: 1280, height: 1000 });
  await openSession(state, page, root.id);
  const tool = (name: string, input: Record<string, string>) =>
    state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: { name, input },
    });
  const openInspection = (name: string) =>
    openWork(
      page.locator('.otk-messages [data-role="assistant"]').filter({
        has: page.getByRole("button", {
          name: `Work log: 1 action. ${name}`,
          exact: true,
        }),
      }),
    );
  await tool("task", {
    subagent_type: "general",
    description: "First inspection",
    prompt: "Run the child probe",
  });
  await tool("bash", {
    command: "echo child_one",
    description: "Child current command",
  });
  await state.queue(["First child completed."]);
  await state.queue(["First parent completed."]);
  await prompt(page, "Delegate first");
  await openInspection("First inspection");
  const task = page.locator("[data-tool=task]");
  await expect(task.locator(".otk-tool-state")).toContainText(
    "First inspection",
  );
  await expect(task.locator(".otk-task-card")).toContainText("Open helper");
  await expect(task.locator(".otk-task-card")).toContainText("bash");
  await expect(page.locator(".otk-permission-dock")).toBeVisible();
  await page.locator(".otk-permission-actions > button").first().click();
  await expect(page.locator("[data-tool=task][data-tool-status=completed]"))
    .toContainText("1 tool call", { timeout: 60000 });
  await expect(page.locator("[data-tool=task][data-tool-status=completed]")).not
    .toContainText("1 tool calls");
  await expect(page.locator(".otk-messages")).toContainText(
    "First parent completed.",
  );
  await sessionStatus(page, root.id, "idle");
  await tool("task", {
    subagent_type: "general",
    description: "Second inspection",
    prompt: "Answer the second child probe",
  });
  await state.queue(["Second child completed."]);
  await state.queue(["Second parent completed."]);
  await prompt(page, "Delegate second");
  // Do not click the previous reply's strip while Enter is still pending.
  await openInspection("Second inspection");
  await expect(
    page.locator(
      "[data-tool=task][data-tool-status=completed] .otk-disclosure-label",
    )
      .filter({ hasText: /^Second inspection$/ }),
  ).toBeVisible({ timeout: 60000 });
  await expect.poll(async () =>
    (await state.native<
      {
        parts: { tool?: string; name?: string; state?: { status: string } }[];
      }[]
    >(`/session/${root.id}/message`)).flatMap((r) => r.parts).filter((p) =>
      (state.controller.info!.version.startsWith("2.")
        ? p.name === "subagent"
        : p.tool === "task") && p.state?.status === "completed"
    ).length
  ).toBe(2);
  await expect(page.locator(".otk-messages")).toContainText(
    "Second parent completed.",
  );
  await sessionStatus(page, root.id, "idle");
  const raw = await state.native<{ id: string; title: string }[]>(
    `/session/${root.id}/children`,
  );
  expect(raw).toHaveLength(2);
  const children = raw.map((c) => ({ ...c, id: state.sessionID(c.id) }));
  const first = children.find((c) => c.title.includes("First inspection"))!,
    second = children.find((c) => c.title.includes("Second inspection"))!;
  await promptBox(page).fill("Unsent parent work");
  await expect(send(page)).toBeEnabled();
  const card =
    '[data-tool=task]:has(.otk-disclosure-label[title="First inspection"]) .otk-task-card';
  await openWork(
    page.locator('.otk-messages [data-role="assistant"]').filter({
      hasText: "First parent completed.",
    }),
  );
  await revealAcquired(page, card);
  await page.locator(card).click();
  const trail = page.getByRole("navigation", { name: "Task sessions" });
  const current = trail.locator('[aria-current="page"]');
  const parent = trail.getByRole("link", { name: "Subagents", exact: true });
  const join = page.getByRole("button", {
    name: "Join the conversation",
    exact: true,
  });
  await expect(page).toHaveURL(new RegExp(`#\/local/${root.id}/${first.id}$`));
  await expect(current).toContainText("First inspection");
  // D17: opening or revisiting a child does not reveal its input or parent's draft.
  await expect(join).toBeVisible();
  await expect(promptBox(page)).toBeHidden();
  await parent.click();
  await expect(page).toHaveURL(new RegExp(`#\/local/${root.id}$`));
  await expectPrompt(promptBox(page), "Unsent parent work");
  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(new RegExp(`${first.id}$`));
  await expect(current).toContainText("First inspection");
  await expect(join).toBeVisible();
  await expect(promptBox(page)).toBeHidden();
  await page.evaluate(() => history.forward());
  await expect(page).toHaveURL(new RegExp(`#\/local/${root.id}$`));
  await expectPrompt(promptBox(page), "Unsent parent work");
  await openWork(
    page.locator('.otk-messages [data-role="assistant"]').filter({
      hasText: "First parent completed.",
    }),
  );
  await revealAcquired(page, card);
  await expect(page.locator(card)).toContainText("1 tool call");
  await expect(page.locator(card)).not.toContainText("1 tool calls");
  await expect(page.locator(card)).toContainText(/\ds/);
  // Details and navigation are separate actions. The shared Open control must
  // show the actual helper, not only settle its navigation callback.
  const helperPill = page.locator(
    '[data-tool=task]:has(.otk-disclosure-label[title="Second inspection"]) .otk-entity-pill',
  ).first();
  await openWork(
    page.locator('.otk-messages [data-role="assistant"]').filter({
      hasText: "Second parent completed.",
    }),
  );
  await revealAcquired(
    page,
    '[data-tool=task]:has(.otk-disclosure-label[title="Second inspection"])',
  );
  await helperPill.click();
  const entityCard = page.locator(".otk-entity:has(.otk-entity-facts:visible)");
  await expect(entityCard).toContainText("Session");
  await entityCard.getByRole("button", { name: "Open", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${second.id}$`));
  await expect(current).toContainText("Second inspection");
  await expect(page.locator(".otk-messages")).toContainText(
    "Second child completed.",
  );
  await parent.click();
  await expectPrompt(promptBox(page), "Unsent parent work");
});

function occupyReadBudget(page: Page, sessionID: string, protocol: number) {
  // A second client of the same sidecar, not a replacement for the app socket.
  return page.evaluateHandle(({ protocol, sessionID }) => {
    const socket = new WebSocket(
      location.origin.replace(/^http/, "ws") + "/api/ws",
    );
    const clientID = crypto.randomUUID();
    let read: RequestRef | undefined;
    let queued: RequestRef | undefined;
    let phase: "opening" | "requested" | "running" | "settled" = "opening";
    const events: {
      t: RequestEvent["t"] | "load.chunk";
      key: string;
      ok?: boolean;
    }[] = [];
    const request = (window: string, sessionID: string) => {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window,
      };
      socket.send(JSON.stringify({
        t: "request",
        ref,
        method: "session.messages",
        params: { sessionID },
      }));
      return ref;
    };
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ t: "hello", protocol }));
    });
    socket.addEventListener("message", ({ data }) => {
      const frame: ServerFrame = JSON.parse(data);
      if (frame.t === "welcome") {
        read = request(frame.requests.window.id, sessionID);
        phase = "requested";
      } else if (frame.t === "ping") {
        socket.send(JSON.stringify({ t: "pong" }));
      } else if (
        frame.t === "request.accepted" || frame.t === "request.progress" ||
        frame.t === "request.result" || frame.t === "request.rejected" ||
        frame.t === "load.chunk"
      ) {
        const key = frame.t === "load.chunk"
          ? frame.request?.key
          : frame.ref.key;
        if (!key || (key !== read?.key && key !== queued?.key)) return;
        events.push(
          frame.t === "request.result"
            ? { t: frame.t, key, ok: frame.outcome.ok }
            : { t: frame.t, key },
        );
        if (key !== read?.key) return;
        if (frame.t === "request.accepted") phase = "running";
        if (frame.t === "request.rejected" || frame.t === "request.result") {
          phase = "settled";
        }
      }
    });
    function probe(other: string) {
      if (
        !read || phase !== "running" || socket.readyState !== WebSocket.OPEN
      ) {
        throw Error("The background read is not in flight");
      }
      queued = request(read.window, other);
      return { read, queued };
    }
    return {
      probe,
      events: () => events,
      status: () => phase,
      close: () => socket.close(),
    };
  }, { protocol, sessionID });
}

test.describe("helper opening under server admission pressure", () => {
  test.use({ profile: "held-native-lanes" });
  test("sessions.open-helper-with-full-read-budget", {
    tag: ["@sessions", "@isolated", "@load"],
  }, async ({ isolatedState: state, page }, info) => {
    test.setTimeout(120_000);
    const frames = await wire(page);
    await state.product("prefs.set", { key: "expandDelegation", value: true });
    const root = await state.native<{ id: string }>("/session", "POST", {
      title: "Navigation parent",
    });
    const background = await state.native<{ id: string; nativeID: string }>(
      "/session",
      "POST",
      { title: "Unrelated transcript" },
    );
    await page.setViewportSize({ width: 1280, height: 1000 });
    await openSession(state, page, root.id);
    const label = "Inspect under load";
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "task",
        input: {
          subagent_type: "general",
          description: label,
          prompt: "Run the navigation probe",
        },
      },
    });
    await state.queue(["The exact helper's reply."]);
    await state.queue(["Delegation finished."]);
    await prompt(page, "Delegate navigation probe");
    await expect(page.locator(".otk-messages")).toContainText(
      "Delegation finished.",
    );
    await openWork(
      page.locator('.otk-messages [data-role="assistant"]').filter({
        hasText: "Delegation finished.",
      }),
    );
    const open = page.getByRole("button", {
      name: `Open helper session: ${label}`,
      exact: true,
    });
    await expect(open).toBeVisible();
    const children = await state.native<{ id: string }[]>(
      `/session/${root.id}/children`,
    );
    expect(children).toHaveLength(1);
    const helper = state.sessionID(children[0].id);

    const stack = state.controller.info!;
    const identity = basename(stack.statePath!).replace(/^otk-/, "");
    // Keep the legacy load limit on restart, after the browser has the parent
    // transcript. A second read now waits instead of being refused.
    await appendFile(
      join(stack.root, `sidecar-${identity}.toml`),
      "\n[requests]\nmaxpending = 1\n",
    );
    const welcomes = () =>
      frames.received.filter((frame) => frame.t === "welcome").length;
    const previousWelcomes = welcomes();
    const previousFrames = frames.received.length;
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await expect.poll(welcomes).toBeGreaterThan(previousWelcomes);
    await expect.poll(() =>
      frames.received.slice(previousFrames).reverse().find((frame) =>
        frame.t === "harness"
      )?.state
    ).toBe("connected");
    // Use the public wire version of the just-accepted application connection.
    const protocol = frames.received.slice(previousFrames).reverse().find(
      (frame) => frame.t === "welcome",
    )?.protocol;
    if (typeof protocol !== "number") throw Error("Missing welcome protocol");
    await expect(open).toBeVisible();
    await expect.poll(() =>
      state.product("prefs.get", {}).then(() => true, () => false)
    ).toBe(true);

    const control = (action: "hold" | "release") =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        action,
        target: "native-digest",
        sessionID: background.nativeID,
      });
    const held = async () =>
      (await state.observe<{
        transport: { path: string; pending: boolean } | null;
      }>()).transport;
    const failedOpen = page.getByText(/The requested view did not open/);
    await control("hold");
    let reader: Awaited<ReturnType<typeof occupyReadBudget>> | undefined;
    let released = false;
    try {
      reader = await occupyReadBudget(page, background.id, protocol);
      await expect.poll(() => reader!.evaluate(({ status }) => status()))
        .toBe("running");
      await expect.poll(held).toMatchObject({ pending: true });
      const { read, queued } = await reader.evaluate(
        ({ probe }, other) => probe(other),
        root.id,
      );
      expect(queued.key).not.toBe(read.key);
      await open.click();
      const trail = page.getByRole("navigation", { name: "Task sessions" });
      const current = trail.locator('[aria-current="page"]').filter({
        hasText: label,
      });
      await expect.poll(async () => {
        if (await failedOpen.isVisible()) return "failed-open notice";
        return await current.isVisible() ? "exact helper" : "not shown";
      }).toBe("exact helper");
      await expect(page).toHaveURL(`${state.url}/#/local/${root.id}/${helper}`);
      await expect(page.getByRole("region", {
        name: "Transcript",
        exact: true,
      })).toBeVisible();
      await expect(failedOpen).toHaveCount(0);
      await expect.poll(() => {
        const selection = frames.sent.find(({ frame }) =>
          frame.method === "tasks.destination" &&
          frame.params?.sessionID === helper
        );
        const terminal = selection &&
          frames.received.find((frame) =>
            frame.ref?.key === selection.frame.ref?.key &&
            (frame.t === "request.result" || frame.t === "request.rejected")
          );
        return terminal && { t: terminal.t, outcome: terminal.outcome };
      }).toMatchObject({ t: "request.result", outcome: { ok: true } });
      const pending = await held();
      expect(pending).toMatchObject({ pending: true });
      expect(await reader.evaluate(({ status }) => status())).toBe("running");
      const before = await reader.evaluate(({ events }) => events());
      expect(before.filter(({ key }) => key === queued.key)).toEqual([]);
      await info.attach("occupied-read-budget", {
        body: JSON.stringify({ read, queued, held: pending, events: before }),
        contentType: "application/json",
      });

      await control("release");
      released = true;
      await expect.poll(async () => {
        const events = await reader!.evaluate(({ events }) => events());
        return events.filter(({ t }) =>
          t === "request.result" || t === "request.rejected"
        ).length;
      }).toBe(2);
      const after = await reader.evaluate(({ events }) => events());
      expect(after.filter(({ t }) => t === "request.rejected")).toEqual([]);
      expect(
        after.filter(({ t }) => t === "request.accepted").map(({ key }) => key),
      ).toEqual([read.key, queued.key]);
      expect(after.filter(({ t }) => t === "request.result")).toEqual([
        { t: "request.result", key: read.key, ok: true },
        { t: "request.result", key: queued.key, ok: true },
      ]);
    } finally {
      if (!released) await control("release");
      await reader?.evaluate(({ close }) => close());
      await reader?.dispose();
    }
    await expect(failedOpen).toHaveCount(0);
  });
});

function backgroundReader(page: Page, protocol: number, ids: string[]) {
  // A second client of the real sidecar, not a replacement for the app socket.
  return page.evaluateHandle(({ protocol, ids }) => {
    const socket = new WebSocket(
      location.origin.replace(/^http/, "ws") + "/api/ws",
    );
    const clientID = crypto.randomUUID();
    const events: RequestEvent[] = [];
    let holder: RequestRef | undefined;
    function request(window: string, method: string, params: unknown) {
      const ref = {
        id: crypto.randomUUID(),
        key: crypto.randomUUID(),
        clientID,
        window,
      };
      socket.send(JSON.stringify({ t: "request", ref, method, params }));
      return ref;
    }
    socket.addEventListener("open", () => {
      socket.send(JSON.stringify({ t: "hello", protocol }));
    });
    socket.addEventListener("message", ({ data }) => {
      const frame: ServerFrame = JSON.parse(data);
      if (frame.t === "welcome") {
        holder = request(frame.requests.window.id, "sessions.identities", {
          ids,
        });
      } else if (frame.t === "ping") {
        socket.send(JSON.stringify({ t: "pong" }));
      } else if (
        frame.t === "request.accepted" || frame.t === "request.rejected" ||
        frame.t === "request.result"
      ) {
        events.push(frame);
      }
    });
    function probe() {
      if (!holder || socket.readyState !== WebSocket.OPEN) {
        throw Error("The background read socket is not ready");
      }
      const probe = request(holder.window, "prefs.get", {});
      // Ingress is FIFO for these background reads on the same socket.
      // The later request joins the running holder, so its acceptance fences
      // the probe's ingress without needing a second execution slot.
      const fence = request(holder.window, "sessions.identities", { ids });
      return { probe, fence };
    }
    return {
      probe,
      holderEvents: () =>
        events.filter((frame) => frame.ref.key === holder?.key),
      eventsFor: (key: string) =>
        events.filter((frame) => frame.ref.key === key),
      close: () => socket.close(),
    };
  }, { protocol, ids });
}

test.describe("helper opening under server admission pressure", () => {
  test.use({ profile: "transport-deleted-seen" });
  test("sessions.open-helper-with-full-metadata-read-budget", {
    tag: ["@sessions", "@isolated", "@load"],
  }, async ({ isolatedState: state, page }, info) => {
    test.setTimeout(120_000);
    const frames = await wire(page);
    await state.product("prefs.set", { key: "expandDelegation", value: true });
    const root = await state.native<{ id: string }>("/session", "POST", {
      title: "Navigation parent",
    });
    const background = await state.native<{ id: string }>("/session", "POST", {
      title: "Unrelated session metadata",
    });
    await page.setViewportSize({ width: 1280, height: 1000 });
    await openSession(state, page, root.id);
    const label = "Inspect under load";
    await state.controller.call("queueScript", {
      lease: state.lease.lease,
      chunks: [],
      tool: {
        name: "task",
        input: {
          subagent_type: "general",
          description: label,
          prompt: "Run the navigation probe",
        },
      },
    });
    await state.queue(["The exact helper's reply."]);
    await state.queue(["Delegation finished."]);
    await prompt(page, "Delegate navigation probe");
    await expect(page.locator(".otk-messages")).toContainText(
      "Delegation finished.",
    );
    await openWork(
      page.locator('.otk-messages [data-role="assistant"]').filter({
        hasText: "Delegation finished.",
      }),
    );
    const open = page.getByRole("button", {
      name: `Open helper session: ${label}`,
      exact: true,
    });
    await expect(open).toBeVisible();
    const children = await state.native<{ id: string }[]>(
      `/session/${root.id}/children`,
    );
    expect(children).toHaveLength(1);
    const helper = state.sessionID(children[0].id);

    // Fence the click to the replacement sidecar, after the browser has the
    // parent transcript. S' has one background slot without an overlay.
    const previousFrames = frames.received.length;
    const reconnected = () => frames.received.slice(previousFrames);
    await state.controller.call("restart", {
      lease: state.lease.lease,
      target: "sidecar",
    });
    await expect.poll(() =>
      reconnected().some((frame) => frame.t === "welcome")
    ).toBe(true);
    await expect.poll(() =>
      reconnected().reverse().find((frame) => frame.t === "harness")?.state
    ).toBe("connected");
    const protocol = reconnected().reverse().find((frame) =>
      frame.t === "welcome"
    )?.protocol;
    if (typeof protocol !== "number") throw Error("Missing welcome protocol");
    await expect(open).toBeVisible();
    await expect.poll(() =>
      state.product("prefs.get", {}).then(() => true, () => false)
    ).toBe(true);

    // Only this reader knows the missing native key, so no app or inventory
    // read can claim the one-shot identity GET gate. The batch also reads a
    // real unrelated session; the native miss is omitted from its result.
    const missing = `ses_${crypto.randomUUID().replaceAll("-", "")}`;
    const control = (action: "hold" | "release") =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        action,
        sessionID: missing,
      });
    const held = async () =>
      (await state.observe<{
        transport: { holding: boolean; entered: boolean; reads: number };
      }>()).transport;
    const nativeGate = { holding: true, entered: true, reads: 1 };
    const failedOpen = page.getByText(/The requested view did not open/);
    let reader: Awaited<ReturnType<typeof backgroundReader>> | undefined;
    try {
      await control("hold");
      reader = await backgroundReader(page, protocol, [
        state.sessionID(missing),
        background.id,
      ]);
      const holderEvents = () => reader!.evaluate((r) => r.holderEvents());
      const holderPhases = async () => (await holderEvents()).map(({ t }) => t);
      await expect.poll(held, { timeout: 30_000 }).toMatchObject(nativeGate);
      await expect.poll(holderPhases).toEqual([
        "request.accepted",
      ]);

      const { probe, fence } = await reader.evaluate((r) => r.probe());
      const eventsFor = (ref: RequestRef) =>
        reader!.evaluate((r, key) => r.eventsFor(key), ref.key);
      const probeEvents = () => eventsFor(probe);
      await expect.poll(() => eventsFor(fence)).toMatchObject([
        { t: "request.accepted", replayed: false },
      ]);
      expect(await probeEvents()).toEqual([]);
      expect(await held()).toMatchObject(nativeGate);
      await info.attach("occupied-read-budget", {
        body: JSON.stringify({
          probe,
          probeEvents: await probeEvents(),
          fenceEvents: await eventsFor(fence),
          held: await held(),
        }),
        contentType: "application/json",
      });

      const beforeClick = frames.sent.length;
      await open.click();
      const trail = page.getByRole("navigation", { name: "Task sessions" });
      const current = trail.locator(
        `[data-crumb="${helper}"][aria-current="page"]`,
      ).filter({ hasText: label });
      await expect.poll(async () => {
        if (await failedOpen.isVisible()) return "failed-open notice";
        return await current.isVisible() ? "exact helper" : "not shown";
      }).toBe("exact helper");
      await expect(page).toHaveURL(`${state.url}/#/local/${root.id}/${helper}`);
      await expect(page.getByRole("region", {
        name: "Transcript",
        exact: true,
      })).toBeVisible();
      await expect(failedOpen).toHaveCount(0);
      await expect.poll(() => {
        const selection = frames.sent.slice(beforeClick).find(({ frame }) =>
          frame.method === "tasks.destination" &&
          frame.params?.sessionID === helper
        );
        return selection &&
          reconnected().find((frame) =>
            frame.ref?.key === selection.frame.ref?.key &&
            (frame.t === "request.result" || frame.t === "request.rejected")
          );
      }).toMatchObject({
        t: "request.result",
        outcome: { ok: true, result: { hierarchy: { rootID: root.id } } },
      });
      expect(await held()).toMatchObject(nativeGate);
      expect(await holderPhases()).toEqual(["request.accepted"]);
      expect(await probeEvents()).toEqual([]);

      await control("release");
      await expect.poll(holderEvents).toMatchObject([
        { t: "request.accepted" },
        {
          t: "request.result",
          outcome: { ok: true, result: [{ id: background.id }] },
        },
      ]);
      await expect.poll(probeEvents).toMatchObject([
        { t: "request.accepted" },
        {
          t: "request.result",
          outcome: { ok: true, result: { expandDelegation: true } },
        },
      ]);
    } finally {
      await control("release");
      await reader?.evaluate(({ close }) => close());
      await reader?.dispose();
    }
    await expect(failedOpen).toHaveCount(0);
  });
});
