// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { ServerFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { throughDuration, wire } from "../../fixtures/wire.ts";
import { expectPrompt, promptBox } from "../../support/prompt.ts";
import type { SyntheticV2Seed } from "../../../support/fixture-control.ts";

interface SyntheticObservation {
  syntheticV2: SyntheticV2Seed;
  browserOperationErrors: string[];
}

async function readLocalCacheCounts(page: Page): Promise<{
  sidebar: number;
  transcripts: number;
}> {
  return await page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("otk.cache.v1", 1);
      request.onerror = () =>
        reject(request.error ?? new Error("IndexedDB open failed"));
      request.onsuccess = () => resolve(request.result);
    });
    try {
      const countStore = (name: string) =>
        new Promise<number>((resolve, reject) => {
          if (!db.objectStoreNames.contains(name)) return resolve(0);
          const tx = db.transaction(name, "readonly");
          const req = tx.objectStore(name).count();
          req.onerror = () =>
            reject(
              req.error ?? new Error(`IndexedDB count failed for ${name}`),
            );
          req.onsuccess = () => resolve(req.result);
        });
      return {
        sidebar: await countStore("sidebar"),
        transcripts: await countStore("transcripts"),
      };
    } finally {
      db.close();
    }
  });
}

async function watchLoaderFlashes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const globals = globalThis as typeof globalThis & {
      syntheticLoaderFlashes?: string[];
      syntheticLoaderObserver?: MutationObserver;
    };
    globals.syntheticLoaderObserver?.disconnect();
    globals.syntheticLoaderFlashes = [];
    const scan = () => {
      const region = document.querySelector('[aria-label="Transcript"]');
      const text = region?.textContent ?? "";
      if (text.includes("Loading messages...")) {
        globals.syntheticLoaderFlashes!.push(text.slice(0, 200));
      }
    };
    const observer = new MutationObserver(scan);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    globals.syntheticLoaderObserver = observer;
  });
}

async function stopLoaderWatch(page: Page): Promise<string[]> {
  return await page.evaluate(() => {
    const globals = globalThis as typeof globalThis & {
      syntheticLoaderFlashes?: string[];
      syntheticLoaderObserver?: MutationObserver;
    };
    globals.syntheticLoaderObserver?.disconnect();
    return globals.syntheticLoaderFlashes ?? [];
  });
}

async function expectAllSyntheticProjects(
  page: Page,
  seed: SyntheticV2Seed,
): Promise<void> {
  for (
    const project of [
      seed.projects.alpha,
      seed.projects.beta,
      seed.projects.gamma,
    ]
  ) {
    await expect(
      page.locator(
        `.otk-project-inbox [data-project=${
          JSON.stringify(project.directory)
        }]`,
      ),
    ).toBeVisible();
  }
}

test.describe("synthetic V2 fresh install startup gate", () => {
  test.beforeEach(({ browserName: _ }, info) => {
    test.skip(
      !info.project.name.startsWith("oc-2."),
      "V2-only synthetic startup gate",
    );
  });
  test.use({ profile: "v2-synthetic-fresh" });

  test("transport.v2-synthetic-fresh-install-populated-harness", {
    tag: ["@transport", "@load", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    test.setTimeout(120_000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });

    const initial = await state.observe<SyntheticObservation>();
    const seed = initial.syntheticV2;
    expect(seed.sessions.all.length).toBeGreaterThanOrEqual(6);
    const traffic = await wire(page);

    // 1. Fresh install starts with adapters off by default.
    await page.goto(state.url);
    await expect(page.getByText("No adapter is on yet.", { exact: true }))
      .toBeVisible();
    const openSettings = page.getByRole("button", {
      name: "Open Settings",
      exact: true,
    });
    await expect(openSettings).toBeVisible();
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(
      (await state.observe<SyntheticObservation>()).browserOperationErrors,
    ).toEqual([]);

    // 2. Enable the V2 host adapter and observe live application in Settings.
    await openSettings.click();
    const adapters = page.getByRole("region", { name: "Adapters" });
    const v2Switch = page.getByRole("switch", { name: /\bV2$/ });
    await expect(v2Switch).toBeVisible();
    await expect(v2Switch).not.toBeChecked();
    const beforeToggle = traffic.connections();
    expect(beforeToggle).toEqual({ opened: 1, closed: 0 });
    await v2Switch.click();
    await expect(v2Switch).toBeChecked();
    await expect(adapters.locator("label").filter({ has: v2Switch }))
      .not.toHaveAttribute("aria-busy", "true");
    await expect(
      adapters.getByText(/take effect when OTK restarts/i),
    ).toHaveCount(0);
    const { items } = await state.product("adapters.list", {});
    expect(items).toContainEqual(expect.objectContaining({
      label: expect.stringMatching(/\bV2$/),
      enabled: true,
      applied: true,
    }));

    // 3. All three projects hydrate in the original page and sidecar socket.
    await page.getByRole("button", { name: "Close settings" }).click();
    await expect(page.getByText("No adapter is on yet.", { exact: true }))
      .toHaveCount(0);
    await expectAllSyntheticProjects(page, seed);
    expect(traffic.connections()).toEqual(beforeToggle);

    // 4. Open both witness sessions in alpha and confirm their messages paint.
    const alphaRow = page.locator(
      `.otk-project-inbox [data-project=${
        JSON.stringify(seed.projects.alpha.directory)
      }] .otk-project-open`,
    );
    await alphaRow.click();
    const openRightPanel = page.getByRole("button", {
      name: "Open right panel",
      exact: true,
    });
    if (await openRightPanel.isVisible()) {
      await openRightPanel.click();
    }

    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    const sessionARow = page.locator(
      `[data-session=${JSON.stringify(seed.sessions.alphaA.id)}]`,
    );
    const sessionBRow = page.locator(
      `[data-session=${JSON.stringify(seed.sessions.alphaB.id)}]`,
    );
    await expect(sessionARow).toBeVisible();
    await expect(sessionBRow).toBeVisible();

    await sessionARow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await sessionBRow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaB.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaB.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaB.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await sessionARow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    // Confirm local cache holds sidebar + both transcripts before reload.
    await expect.poll(async () => (await readLocalCacheCounts(page)).sidebar)
      .toBeGreaterThan(0);
    await expect.poll(async () =>
      (await readLocalCacheCounts(page)).transcripts
    ).toBeGreaterThanOrEqual(2);

    // 5. Same-profile reload returns projects and session A without sticking on a loader.
    await page.reload();
    await expectAllSyntheticProjects(page, seed);
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    await expect(transcript).not.toContainText("Loading messages...");

    // 6. Switch A -> B -> A with no loader flash and stable WebSocket.
    const closesBeforeSwitch = traffic.connections().closed;
    await sessionBRow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaB.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaB.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaB.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await watchLoaderFlashes(page);
    await sessionARow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await sessionBRow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaB.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaB.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaB.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await sessionARow.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    const flashes = await stopLoaderWatch(page);
    expect(flashes).toEqual([]);

    await throughDuration(2_000, async () => {
      expect(traffic.connections().closed).toBe(closesBeforeSwitch);
      await expect(
        page.locator(".otk-server-status[data-connection=local]"),
      ).toHaveAttribute("aria-label", /: connected;/);
    });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(
      (await state.observe<SyntheticObservation>()).browserOperationErrors,
    ).toEqual([]);
  });
});

test.describe("synthetic V2 upgrade startup gate", () => {
  test.beforeEach(({ browserName: _ }, info) => {
    test.skip(
      !info.project.name.startsWith("oc-2."),
      "V2-only synthetic startup gate",
    );
  });
  test.use({ profile: "v2-synthetic-upgrade" });

  test("transport.v2-synthetic-upgrade-auto-enables-populated-harness", {
    tag: ["@transport", "@load", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    test.setTimeout(120_000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });

    const initial = await state.observe<SyntheticObservation>();
    const seed = initial.syntheticV2;
    const traffic = await wire(page);

    // 1. Cold load: upgraded otk.db auto-enables V2 and hydrates projects + tasks + Task A.
    await page.goto(`${state.url}/#/local/${seed.sessions.alphaA.id}`);
    await expect(page.getByText("No adapter is on yet.", { exact: true }))
      .toHaveCount(0);
    await expectAllSyntheticProjects(page, seed);

    const taskStrip = page.locator(".otk-task-strip");
    const taskATab = taskStrip.locator('[data-tab="synth-task-a"]');
    const taskBTab = taskStrip.locator('[data-tab="synth-task-b"]');
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();

    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    // Confirm IndexedDB local cache is populated before same-profile reload.
    await expect.poll(async () => (await readLocalCacheCounts(page)).sidebar)
      .toBeGreaterThan(0);
    await expect.poll(async () =>
      (await readLocalCacheCounts(page)).transcripts
    ).toBeGreaterThan(0);

    // 2. Same-profile reload preserves projects, tasks, and Task A without sticking on a loader.
    await page.reload();
    await expectAllSyntheticProjects(page, seed);
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    await expect(transcript).not.toContainText("Loading messages...");

    const cacheAfterReload = await readLocalCacheCounts(page);
    expect(cacheAfterReload.sidebar).toBeGreaterThan(0);
    expect(cacheAfterReload.transcripts).toBeGreaterThan(0);

    // 3. Switch Task A -> Task B -> Task A with no loader flash and stable WebSocket.
    const closesBeforeSwitch = traffic.connections().closed;
    await taskBTab.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaB.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaB.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaB.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    // Return to Task A, then measure a full A -> B -> A warm switch for zero loader flash.
    await watchLoaderFlashes(page);
    await taskATab.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await taskBTab.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaB.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaB.prompt);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await taskATab.click();
    await expect(page).toHaveURL(new RegExp(`${seed.sessions.alphaA.id}$`));
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    const flashes = await stopLoaderWatch(page);
    expect(flashes).toEqual([]);

    // 4. Steady-window WebSocket stability and 0 operation browser: server errors.
    await throughDuration(2_000, async () => {
      expect(traffic.connections().closed).toBe(closesBeforeSwitch);
      await expect(
        page.locator(".otk-server-status[data-connection=local]"),
      ).toHaveAttribute("aria-label", /: connected;/);
    });

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(
      (await state.observe<SyntheticObservation>()).browserOperationErrors,
    ).toEqual([]);
  });

  test("transport.v2-synthetic-cold-reload-paints-cache-before-welcome", {
    tag: ["@transport", "@load", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    test.setTimeout(120_000);
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("console", (message) => {
      if (message.type() === "error") consoleErrors.push(message.text());
    });

    const initial = await state.observe<SyntheticObservation>();
    const seed = initial.syntheticV2;
    const traffic = await wire(page);

    // 1. Prime LocalCache with projects, tasks, active project sessions, and active transcript.
    await page.goto(`${state.url}/#/local/${seed.sessions.alphaA.id}`);
    await expectAllSyntheticProjects(page, seed);
    const openRightPanel = page.getByRole("button", {
      name: "Open right panel",
      exact: true,
    });
    if (await openRightPanel.isVisible()) {
      await openRightPanel.click();
    }

    const taskStrip = page.locator(".otk-task-strip");
    const taskATab = taskStrip.locator('[data-tab="synth-task-a"]');
    const taskBTab = taskStrip.locator('[data-tab="synth-task-b"]');
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();

    const sessionARow = page.locator(
      `[data-session=${JSON.stringify(seed.sessions.alphaA.id)}]`,
    );
    const sessionBRow = page.locator(
      `[data-session=${JSON.stringify(seed.sessions.alphaB.id)}]`,
    );
    await expect(sessionARow).toBeVisible();
    await expect(sessionBRow).toBeVisible();

    const transcript = page.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");

    await expect.poll(async () => (await readLocalCacheCounts(page)).sidebar)
      .toBeGreaterThan(0);
    await expect.poll(async () =>
      (await readLocalCacheCounts(page)).transcripts
    ).toBeGreaterThan(0);

    // 2. Hold WS from welcome onward and reload: cached projects, tasks, and active transcript
    // must paint from LocalCache BEFORE welcome is delivered.
    let holdingWelcome = false;
    traffic.hold((frame) => {
      if (frame.t === "welcome") holdingWelcome = true;
      return holdingWelcome;
    });
    await page.reload();
    await expect.poll(() => holdingWelcome).toBe(true);

    await expectAllSyntheticProjects(page, seed);
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).not.toContainText("Loading messages...");

    // 3. Deliver welcome + prefs while still holding live inbox/order/programs/sessions.list:
    // seeded projects, tasks, session rows, and active transcript must stay painted.
    traffic.hold((frame, request) =>
      frame.t === "projects.order" ||
      frame.t === "programs" ||
      frame.t === "inbox.snapshot" ||
      frame.t === "load.chunk" ||
      (frame.t === "request.result" &&
        (request?.method === "sessions.list" ||
          request?.method === "tasks.destination" ||
          request?.method === "session.messages"))
    );
    for (const item of traffic.held.splice(0)) {
      const holdAgain = item.frame.t === "projects.order" ||
        item.frame.t === "programs" ||
        item.frame.t === "inbox.snapshot" ||
        item.frame.t === "load.chunk" ||
        (item.frame.t === "request.result" &&
          (item.request?.method === "sessions.list" ||
            item.request?.method === "tasks.destination" ||
            item.request?.method === "session.messages"));
      if (holdAgain) traffic.held.push(item);
      else item.deliver();
    }

    await expectAllSyntheticProjects(page, seed);
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();
    await expect(sessionARow).toBeVisible();
    await expect(sessionBRow).toBeVisible();
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);

    // 4. Release all live frames and confirm clean authoritative settlement with 0 errors.
    await watchLoaderFlashes(page);
    traffic.release();
    await expectAllSyntheticProjects(page, seed);
    await expect(taskATab).toBeVisible();
    await expect(taskBTab).toBeVisible();
    await expect(sessionARow).toBeVisible();
    await expect(sessionBRow).toBeVisible();
    await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
    await expect(transcript).toContainText(seed.sessions.alphaA.reply);
    await expect(transcript).toHaveAttribute("aria-busy", "false");
    const flashes = await stopLoaderWatch(page);
    expect(flashes).toEqual([]);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(
      (await state.observe<SyntheticObservation>()).browserOperationErrors,
    ).toEqual([]);
  });

  test(
    "transport.v2-synthetic-inplace-restart-keeps-send-enabled-and-zero-loading-flash",
    {
      tag: ["@transport", "@load", "@composer", "@isolated"],
    },
    async ({ isolatedState: state, page }) => {
      test.setTimeout(120_000);
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      page.on("pageerror", (error) => pageErrors.push(String(error)));
      page.on("console", (message) => {
        if (message.type() === "error") consoleErrors.push(message.text());
      });

      const initial = await state.observe<SyntheticObservation>();
      const seed = initial.syntheticV2;

      // Intercept WS so after in-place restart we can keep harness status at
      // "connecting" while inbox.snapshot/sessions.list are held, proving:
      // 1) zero "Loading tasks..." / "Loading sessions..." / row blanking, and
      // 2) Send stays enabled and admits into server Prompt Ledger before
      //    harness becomes "connected".
      let keepHarnessConnecting = false;
      let holdLiveRefresh = false;
      const heldFrames: (() => void)[] = [];
      const enqueueReceipts: { key: string; ok: boolean }[] = [];
      const enqueueKeys = new Set<string>();
      await page.routeWebSocket("**/ws", (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
          const frame = JSON.parse(String(message));
          if (
            frame.t === "request" &&
            frame.method === "session.outbox.enqueue" &&
            frame.ref?.key
          ) {
            enqueueKeys.add(frame.ref.key);
          }
          server.send(message);
        });
        server.onMessage((message) => {
          const frame = JSON.parse(String(message)) as ServerFrame;
          if (
            frame.t === "request.result" && frame.ref?.key &&
            enqueueKeys.has(frame.ref.key)
          ) {
            enqueueReceipts.push({
              key: frame.ref.key,
              ok: (frame.outcome as { ok: boolean }).ok,
            });
          }
          if (keepHarnessConnecting && frame.t === "welcome") {
            const patched = {
              ...frame,
              harness: "connecting",
              ...(frame.roster
                ? {
                  roster: {
                    ...frame.roster,
                    instances: frame.roster.instances.map((item) => ({
                      ...item,
                      status: "connecting",
                    })),
                  },
                }
                : {}),
            };
            socket.send(JSON.stringify(patched));
            return;
          }
          if (
            keepHarnessConnecting && frame.t === "harness" &&
            (frame.state === "connected" ||
              frame.target?.status === "connected")
          ) {
            heldFrames.push(() => socket.send(message));
            return;
          }
          if (
            holdLiveRefresh &&
            (frame.t === "inbox.snapshot" || frame.t === "load.chunk" ||
              (frame.t === "request.result" &&
                !enqueueKeys.has(frame.ref?.key ?? "")))
          ) {
            heldFrames.push(() => socket.send(message));
            return;
          }
          socket.send(message);
        });
      });

      // 1. Open alphaA with right Sessions panel open and wait for settled state.
      await page.goto(`${state.url}/#/local/${seed.sessions.alphaA.id}`);
      await expectAllSyntheticProjects(page, seed);
      const openRightPanel = page.getByRole("button", {
        name: "Open right panel",
        exact: true,
      });
      if (await openRightPanel.isVisible()) {
        await openRightPanel.click();
      }
      const taskStrip = page.locator(".otk-task-strip");
      const taskATab = taskStrip.locator('[data-tab="synth-task-a"]');
      const taskBTab = taskStrip.locator('[data-tab="synth-task-b"]');
      const sessionARow = page.locator(
        `[data-session=${JSON.stringify(seed.sessions.alphaA.id)}]`,
      );
      const sessionBRow = page.locator(
        `[data-session=${JSON.stringify(seed.sessions.alphaB.id)}]`,
      );
      const transcript = page.getByRole("region", {
        name: "Transcript",
        exact: true,
      });
      await expect(taskATab).toBeVisible();
      await expect(taskBTab).toBeVisible();
      await expect(sessionARow).toBeVisible();
      await expect(sessionBRow).toBeVisible();
      await expect(page.locator(".otk-session-loading-row")).toHaveCount(0);
      await expect(transcript).toContainText(seed.sessions.alphaA.prompt);
      await expect(transcript).toContainText(seed.sessions.alphaA.reply);
      await expect(transcript).toHaveAttribute("aria-busy", "false");

      // 2. Start DOM observer for any loading flash or session-row blanking.
      await page.evaluate(() => {
        const g = globalThis as typeof globalThis & {
          rl2Flashes?: string[];
          rl2Observer?: MutationObserver;
        };
        g.rl2Observer?.disconnect();
        g.rl2Flashes = [];
        const scan = () => {
          for (
            const forbidden of [
              "Loading tasks...",
              "Loading sessions...",
              "Loading messages...",
            ]
          ) {
            if ((document.body.textContent ?? "").includes(forbidden)) {
              const hit = Array.from(document.querySelectorAll("*")).find(
                (el) =>
                  el.children.length === 0 &&
                  (el.textContent ?? "").includes(forbidden),
              );
              const detail = hit
                ? `${forbidden} (${hit.tagName}.${hit.className})`
                : forbidden;
              g.rl2Flashes!.push(detail);
            }
          }
          const rows = document.querySelectorAll(
            ".otk-project-sessions [data-session]",
          );
          if (rows.length === 0) g.rl2Flashes!.push("blank-session-rows");
        };
        const observer = new MutationObserver(scan);
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        g.rl2Observer = observer;
      });

      // 3. Perform real in-place OTK server restart while tab stays open,
      // keeping harness "connecting" and holding live refresh frames.
      keepHarnessConnecting = true;
      holdLiveRefresh = true;
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });

      // Wait for post-restart welcome + held live refresh frames.
      await expect.poll(() => heldFrames.length, { timeout: 30_000 })
        .toBeGreaterThan(0);

      // Tasks, session rows, and transcript must all remain painted!
      await expect(taskATab).toBeVisible();
      await expect(taskBTab).toBeVisible();
      await expect(sessionARow).toBeVisible();
      await expect(sessionBRow).toBeVisible();
      await expect(transcript).toContainText(seed.sessions.alphaA.prompt);

      // Send must stay ENABLED while harness is still "connecting" and admit
      // through the server Prompt Ledger without waiting for harness connected.
      await state.queue(["Delivered after restart"]);
      const input = promptBox(page);
      const send = page.getByRole("button", { name: "Send", exact: true });
      await input.fill("Queued across restart before harness connected");
      await expect(send).toBeEnabled();
      await send.click();
      await expectPrompt(input, "");
      await expect(
        page.locator("[data-role=user]").filter({
          hasText: "Queued across restart before harness connected",
        }),
      ).toBeVisible();
      await expect.poll(() => enqueueReceipts.some((r) => r.ok), {
        timeout: 20_000,
      }).toBe(true);

      // 4. Release held live refresh & harness connected frames and confirm
      // clean settlement + native delivery with zero loading flashes or row blanking.
      keepHarnessConnecting = false;
      holdLiveRefresh = false;
      for (const deliver of heldFrames.splice(0)) deliver();
      await expect(
        page.locator(".otk-server-status[data-connection=local]"),
      ).toHaveAttribute("aria-label", /: connected;/, { timeout: 30_000 });
      await expect(transcript).toContainText("Delivered after restart", {
        timeout: 30_000,
      });
      await expect(taskATab).toBeVisible();
      await expect(taskBTab).toBeVisible();
      await expect(sessionARow).toBeVisible();
      await expect(sessionBRow).toBeVisible();

      const flashes = await page.evaluate(() => {
        const g = globalThis as typeof globalThis & {
          rl2Flashes?: string[];
          rl2Observer?: MutationObserver;
        };
        g.rl2Observer?.disconnect();
        return g.rl2Flashes ?? [];
      });
      expect(flashes).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(
        (await state.observe<SyntheticObservation>()).browserOperationErrors,
      ).toEqual([]);
    },
  );
});
