// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { type Frame, openSession, wire } from "../../fixtures/wire.ts";
import { prompt, settledNativeReply } from "../../pages/transcript.ts";

const taskTab = (page: Page, id: string) =>
  page.locator(`[role="tab"][data-tab=${JSON.stringify(id)}]`);

interface StoredProject {
  directory: string;
  tasks: { id: string; name: string; sessions: string[] }[];
  openedSessions?: Record<string, number | null>;
  tasksComplete?: boolean;
  taskVersion?: number;
}

interface StoredCacheSnapshot {
  hasRoster: boolean;
  project?: StoredProject;
  sessionIDs: string[];
  transcripts: { sessionID: string; itemIDs: string[] }[];
}

async function readCacheSnapshot(
  page: Page,
  directory: string,
): Promise<StoredCacheSnapshot> {
  return await page.evaluate(async (dir) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("otk.cache.v1");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      const tx = db.transaction(["sidebar", "transcripts"], "readonly");
      const sidebarStore = tx.objectStore("sidebar");
      const transcriptStore = tx.objectStore("transcripts");
      const [sidebarKeys, sidebarValues, transcriptValues] = await Promise.all([
        new Promise<IDBValidKey[]>((resolve, reject) => {
          const r = sidebarStore.getAllKeys();
          r.onerror = () => reject(r.error);
          r.onsuccess = () => resolve(r.result);
        }),
        new Promise<unknown[]>((resolve, reject) => {
          const r = sidebarStore.getAll();
          r.onerror = () => reject(r.error);
          r.onsuccess = () => resolve(r.result);
        }),
        new Promise<
          { sessionID: string; items?: { id: string }[] }[]
        >((resolve, reject) => {
          const r = transcriptStore.getAll();
          r.onerror = () => reject(r.error);
          r.onsuccess = () => resolve(r.result);
        }),
      ]);
      let hasRoster = false;
      let project: StoredProject | undefined;
      const sessionIDs: string[] = [];
      for (let i = 0; i < sidebarKeys.length; i++) {
        const key = sidebarKeys[i];
        const value = sidebarValues[i];
        if (!Array.isArray(key)) continue;
        if (key[2] === "roster") hasRoster = true;
        if (key[2] === "project" && key[3] === dir) {
          project = value as StoredProject;
        }
        if (key[2] === "session" && typeof key[3] === "string") {
          sessionIDs.push(key[3]);
        }
      }
      return {
        hasRoster,
        project,
        sessionIDs,
        transcripts: transcriptValues.map((t) => ({
          sessionID: t.sessionID,
          itemIDs: (t.items ?? []).map((item) => item.id),
        })),
      };
    } finally {
      db.close();
    }
  }, directory);
}

async function sendAndCacheReply(
  state: TestState,
  page: Page,
  sessionID: string,
  replyText: string,
) {
  const transcript = page.getByRole("region", {
    name: "Transcript",
    exact: true,
  });
  await state.queue([replyText]);
  await prompt(page, `Prompt for ${sessionID}`);
  await expect(transcript.getByText(replyText, { exact: true })).toBeVisible();
  const replyID = await settledNativeReply(state, sessionID, replyText);
  await expect.poll(async () => {
    const snap = await readCacheSnapshot(page, state.directory);
    return snap.transcripts.some((t) =>
      t.sessionID === sessionID &&
      t.itemIDs.some((id) => id === replyID || id.endsWith(replyID))
    );
  }).toBe(true);
  return { transcript, replyID };
}

async function goOffline(page: Page) {
  await page.route("**/api/**", (route) => route.abort("internetdisconnected"));
  await page.routeWebSocket("**/ws", (socket) => {
    socket.close();
  });
}

test(
  "transport.offline-reload-restores-project-tasks-tabs-and-transcript",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    // 1. Prime taskAlpha (sesA1, sesA2) and taskBeta (sesB1).
    const sesA1 = await state.product("session.create", {
      directory: state.directory,
      title: "Alpha Session One",
    });
    const sesA2 = await state.product("session.create", {
      directory: state.directory,
      title: "Alpha Session Two",
    });
    const sesB1 = await state.product("session.create", {
      directory: state.directory,
      title: "Beta Session One",
    });
    const taskAlpha = await state.product("tasks.create", {
      directory: state.directory,
      name: "Alpha Task",
      sessions: [sesA1.id, sesA2.id],
    });
    const taskBeta = await state.product("tasks.create", {
      directory: state.directory,
      name: "Beta Task",
      sessions: [sesB1.id],
    });
    await state.product("sessions.opened", {
      sessionID: sesA1.id,
      opened: true,
    });
    await state.product("sessions.opened", {
      sessionID: sesA2.id,
      opened: true,
    });
    await state.product("sessions.opened", {
      sessionID: sesB1.id,
      opened: true,
    });

    // Open sesA2 and cache a reply in it while both sesA1 and sesA2 are opened.
    await openSession(state, page, sesA2.id);
    const alphaReply = "Offline restored Alpha Two answer.";
    const { transcript } = await sendAndCacheReply(
      state,
      page,
      sesA2.id,
      alphaReply,
    );

    // Visit sesB1 last so persisted projectLocations remembers sesB1, NOT sesA2!
    await openSession(state, page, sesB1.id);
    await expect(taskTab(page, taskBeta.id)).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Wait for IndexedDB priming: roster, project (both tasks + opened sesA1 & sesA2),
    // and sesA2 session record + transcript.
    await expect.poll(async () => {
      const snap = await readCacheSnapshot(page, state.directory);
      const taskIDs = snap.project?.tasks.map((t) => t.id) ?? [];
      const opened = snap.project?.openedSessions ?? {};
      return snap.hasRoster &&
        taskIDs.includes(taskAlpha.id) &&
        taskIDs.includes(taskBeta.id) &&
        sesA1.id in opened &&
        sesA2.id in opened &&
        snap.sessionIDs.includes(sesA2.id);
    }).toBe(true);

    // 2. Go completely offline (block all API requests and close WebSockets).
    await goOffline(page);

    const projectRow = page.locator(
      `[data-server=local][data-project=${JSON.stringify(state.directory)}]`,
    );
    const assertRestored = async () => {
      await expect(projectRow).toBeVisible();
      await expect(taskTab(page, taskAlpha.id)).toBeVisible();
      await expect(taskTab(page, taskAlpha.id)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(taskTab(page, taskBeta.id)).toBeVisible();
      await expect(taskTab(page, taskBeta.id)).toHaveAttribute(
        "aria-selected",
        "false",
      );
      await expect(page.locator(`[data-crumb="${sesA1.id}"]`)).toBeVisible();
      await expect(
        page.locator(`[data-crumb="${sesA2.id}"][aria-current="page"]`),
      ).toBeVisible();
      await expect(transcript.getByText(alphaReply, { exact: true }))
        .toBeVisible();
      await expect(transcript).toHaveAttribute("aria-busy", "false");
    };

    // 3. Navigate directly to sesA2 while offline (outside projectLocations).
    await page.goto(`${state.url}/#/local/${sesA2.id}`);
    await assertRestored();

    // 4. Reload the page while still completely offline and re-assert everything.
    await page.reload();
    await assertRestored();
  },
);

test(
  "transport.offline-reload-places-legacy-taskless-session-under-discovered",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    const sesTask = await state.product("session.create", {
      directory: state.directory,
      title: "Task Owned Session",
    });
    const sesLegacy = await state.product("session.create", {
      directory: state.directory,
      title: "Legacy Taskless Session",
    });
    const taskAlpha = await state.product("tasks.create", {
      directory: state.directory,
      name: "Alpha Task",
      sessions: [sesTask.id],
    });

    await openSession(state, page, sesTask.id);
    await openSession(state, page, sesLegacy.id);
    const legacyReply = "Legacy taskless offline reply.";
    const { transcript } = await sendAndCacheReply(
      state,
      page,
      sesLegacy.id,
      legacyReply,
    );

    await expect.poll(async () => {
      const snap = await readCacheSnapshot(page, state.directory);
      const taskIDs = snap.project?.tasks.map((t) => t.id) ?? [];
      return snap.hasRoster &&
        taskIDs.includes(taskAlpha.id) &&
        snap.sessionIDs.includes(sesLegacy.id);
    }).toBe(true);

    await goOffline(page);
    await page.reload();

    const projectRow = page.locator(
      `[data-server=local][data-project=${JSON.stringify(state.directory)}]`,
    );
    await expect(projectRow).toBeVisible();
    await expect(taskTab(page, taskAlpha.id)).toBeVisible();
    await expect(taskTab(page, taskAlpha.id)).toHaveAttribute(
      "aria-selected",
      "false",
    );
    await expect(
      page.locator('.otk-breadcrumb-row[data-trail-kind="discovered"]'),
    ).toBeVisible();
    await expect(page.locator(".otk-discovered-crumb")).toContainText(
      "Session map",
    );
    await expect(
      page.locator(`[data-crumb="${sesLegacy.id}"][aria-current="page"]`),
    ).toBeVisible();
    await expect(transcript.getByText(legacyReply, { exact: true }))
      .toBeVisible();
    await expect(transcript).toHaveAttribute("aria-busy", "false");
  },
);

test(
  "transport.reload-preserves-cached-tasks-and-tabs-across-unscoped-snapshot",
  { tag: ["@transport", "@isolated"] },
  async ({ isolatedState: state, page }) => {
    let stripNextHello = false;
    const traffic = await wire(page, (frame: Frame) => {
      if (stripNextHello && frame.t === "hello" && frame.view) {
        stripNextHello = false;
        const view = { ...(frame.view as Record<string, unknown>) };
        delete view.directory;
        delete view.selected;
        return { ...frame, view };
      }
      return frame;
    });

    const sesA1 = await state.product("session.create", {
      directory: state.directory,
      title: "Alpha One",
    });
    const sesA2 = await state.product("session.create", {
      directory: state.directory,
      title: "Alpha Two",
    });
    const sesB1 = await state.product("session.create", {
      directory: state.directory,
      title: "Beta One",
    });
    const taskAlpha = await state.product("tasks.create", {
      directory: state.directory,
      name: "Alpha Task",
      sessions: [sesA1.id, sesA2.id],
    });
    const taskBeta = await state.product("tasks.create", {
      directory: state.directory,
      name: "Beta Task",
      sessions: [sesB1.id],
    });
    await state.product("sessions.opened", {
      sessionID: sesA1.id,
      opened: true,
    });
    await state.product("sessions.opened", {
      sessionID: sesA2.id,
      opened: true,
    });
    await state.product("sessions.opened", {
      sessionID: sesB1.id,
      opened: true,
    });

    await openSession(state, page, sesA2.id);
    const cachedReply = "Survived unscoped snapshot intact.";
    const { transcript } = await sendAndCacheReply(
      state,
      page,
      sesA2.id,
      cachedReply,
    );

    await expect.poll(async () => {
      const snap = await readCacheSnapshot(page, state.directory);
      const taskIDs = snap.project?.tasks.map((t) => t.id) ?? [];
      const opened = snap.project?.openedSessions ?? {};
      return snap.hasRoster &&
        taskIDs.includes(taskAlpha.id) &&
        taskIDs.includes(taskBeta.id) &&
        sesA1.id in opened &&
        sesA2.id in opened;
    }).toBe(true);

    // On reload: strip directory & selected from the first hello.view so the REAL
    // server emits an authentic unscoped inbox.snapshot (taskDirectory: null, tasks: []),
    // and hold the subsequent project-scoped inbox.snapshot.
    const receivedStart = traffic.received.length;
    stripNextHello = true;
    traffic.hold(
      (frame) =>
        frame.t === "inbox.snapshot" &&
        frame.taskDirectory === state.directory,
    );

    await page.reload();

    // Confirm the browser actually received the server's real unscoped snapshot
    // AND the scoped snapshot is currently held behind it.
    await expect.poll(() =>
      traffic.received.slice(receivedStart).some((frame) =>
        frame.t === "inbox.snapshot" &&
        frame.taskDirectory === null &&
        Array.isArray(
          (frame.inbox as { tasks?: unknown[] } | undefined)?.tasks,
        ) &&
        ((frame.inbox as { tasks: unknown[] }).tasks.length === 0)
      )
    ).toBe(true);
    await expect.poll(() =>
      traffic.held.some(({ frame }) =>
        frame.t === "inbox.snapshot" && frame.taskDirectory === state.directory
      )
    ).toBe(true);

    // While ONLY the unscoped snapshot has landed, cached tasks, opened crumbs,
    // transcript, AND IndexedDB tasks/openedSessions MUST remain completely intact!
    await expect(taskTab(page, taskAlpha.id)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(taskTab(page, taskBeta.id)).toHaveAttribute(
      "aria-selected",
      "false",
    );
    await expect(page.locator(`[data-crumb="${sesA1.id}"]`)).toBeVisible();
    await expect(
      page.locator(`[data-crumb="${sesA2.id}"][aria-current="page"]`),
    ).toBeVisible();
    await expect(transcript.getByText(cachedReply, { exact: true }))
      .toBeVisible();

    const snapDuringUnscoped = await readCacheSnapshot(page, state.directory);
    expect(snapDuringUnscoped.project?.tasks.map((t) => t.id)).toEqual(
      expect.arrayContaining([taskAlpha.id, taskBeta.id]),
    );
    expect(snapDuringUnscoped.project?.openedSessions).toMatchObject({
      [sesA1.id]: expect.anything(),
      [sesA2.id]: expect.anything(),
    });

    // Release the held scoped snapshot and verify live continuity.
    traffic.release();
    const liveReply = "Live turn after scoped snapshot released.";
    await state.queue([liveReply]);
    await prompt(page, "Continue live after reload");
    await expect(transcript.getByText(liveReply, { exact: true }))
      .toBeVisible();
    await expect(taskTab(page, taskAlpha.id)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.locator(`[data-crumb="${sesA1.id}"]`)).toBeVisible();
    await expect(
      page.locator(`[data-crumb="${sesA2.id}"][aria-current="page"]`),
    ).toBeVisible();
  },
);
