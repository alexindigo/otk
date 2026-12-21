// SPDX-License-Identifier: LGPL-3.0-only
import { promptBox } from "../support/prompt.ts";
import { send } from "../pages/primary-action.ts";
import { isolatedTest as test } from "../fixtures/isolated.ts";
import { expect } from "../fixtures/evidence.ts";
import {
  type ScaleFrame,
  scaleGenerations,
  scaleWire,
} from "../fixtures/scale-wire.ts";

interface Watch {
  directory: string;
  files: boolean;
  acquired: number;
  subscriptions: number;
  releases: number;
  unsubscriptions: number;
  aborted: boolean;
  latePublications: number;
}
test.use({ profile: "contract-scale-files" });
// The existing scale budget covers the costly isolated fixture as well.
test.describe.configure({ timeout: 600_000 });
test(
  "scale.complete-catalogs-keyed-tasks-provider",
  { tag: ["@scale"] },
  async ({ isolatedState: state, page }, info) => {
    const initial = await state.observe<
      {
        counts: unknown;
        expectedCounts: unknown;
        files: number;
        manifest: { sessions: { id: string }[] };
      }
    >();
    expect(initial.counts).toEqual(initial.expectedCounts);
    expect(initial.files).toBe(10000);
    let observePublication: ((event: ScaleFrame) => void) | undefined;
    const target = initial.manifest.sessions[0],
      frames = scaleWire(page, (event) => observePublication?.(event)),
      samples: unknown[] = [];
    await page.addInitScript(
      `globalThis.remainingDemand=[];globalThis.remainingSockets=[];(()=>{const Native=WebSocket;globalThis.WebSocket=class extends Native{constructor(...args){super(...args);remainingSockets.push(this)}};const send=WebSocket.prototype.send;WebSocket.prototype.send=function(data){const frame=JSON.parse(data);if(typeof frame.method==='string'&&/^(catalogs\\.|frecency\\.)/.test(frame.method))remainingDemand.push({method:frame.method,at:performance.now(),stack:new Error().stack});return send.call(this,data)}})()`,
    );
    const paintStart = performance.now();
    await page.goto(`${state.url}/#/local/${target.id}`);
    await expect(promptBox(page)).toBeVisible();
    // The scale case owns the readiness lifetime. A browser-owned population
    // join observes the end consumer without racing a separate short poll
    // deadline against a single long rendering turn.
    const population = await page.locator(".otk-task-list").evaluate((list) =>
      new Promise<number>((resolve) => {
        const check = () => {
          const count = list.querySelectorAll("[data-tab]").length;
          if (count < 251) return;
          observer.disconnect();
          resolve(count);
        };
        const observer = new MutationObserver(check);
        observer.observe(list, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-tab"],
        });
        check();
      })
    );
    expect(population).toBeGreaterThanOrEqual(251);
    await expect(page.locator('.otk-task-list [data-tab^="scale-task-"]'))
      .toHaveCount(251);
    const paintMs = performance.now() - paintStart;
    const prompt = promptBox(page),
      autocomplete = page.locator(".otk-autocomplete");
    const fill = async (text: string) => {
      await prompt.click();
      await page.keyboard.press("Control+a");
      await page.keyboard.insertText(text);
    };
    await fill("@candidate-09999");
    type CatalogFrame = {
      t: string;
      kind?: string;
      last?: boolean;
      generation?: string;
      revision?: number;
      items?: { path?: string }[];
    };
    const publications = () =>
      frames.filter((event) =>
        event.direction === "received" && event.frame.t.startsWith("catalog.")
      ).map((event) => event.frame as CatalogFrame);
    const acquisitionStart = performance.now();
    while (
      !publications().some((frame) =>
        frame.t === "catalog.chunk" && frame.kind === "files" && frame.last
      )
    ) {
      const previous = publications().length;
      await expect.poll(() => publications().length, {
        timeout: 60_000,
        message: "Native catalog acquisition must keep completing publications",
      }).toBeGreaterThan(previous);
      samples.push({
        phase: "catalog-acquisition",
        publications: publications().length,
        ms: performance.now() - acquisitionStart,
      });
    }
    const terminal = publications().filter((frame) =>
      frame.kind === "files" && frame.last
    ).at(-1)!;
    const candidates = publications().filter((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "files" &&
      frame.generation === terminal.generation &&
      frame.revision === terminal.revision
    ).flatMap((frame) => frame.items ?? []).map((item) => item.path ?? "")
      .filter((path) => /candidate-\d{5}\.txt$/.test(path));
    expect(candidates).toHaveLength(10000);
    expect(new Set(candidates).size).toBe(10000);
    await expect(autocomplete).toContainText("candidate-09999.txt", {
      timeout: 120_000,
    });
    const requests = () =>
      frames.filter((e) =>
        e.direction === "sent" && e.frame.t === "request" &&
        /^(catalogs\.|agents\.list|models\.list|commands\.list|resources\.list|find\.files|frecency\.list)/
          .test(e.frame.method)
      );
    const audit = async (
      live: "mention" | "passive" | "closed",
      expectedFileWatches: number,
    ) => {
      await expect.poll(() => {
        const accepted = scaleGenerations(frames).filter((g) => g.welcomes);
        return accepted.length > 0 &&
          accepted.every((g) =>
            g.requests.some((r) => r.method === "catalogs.watch" && !r.files) &&
            g.requests.some((r) => r.method === "frecency.list")
          );
      }).toBe(true);
      const generations = scaleGenerations(frames),
        accepted = generations.filter((g) => g.welcomes);
      const fileWatches =
        accepted.flatMap((g) =>
          g.requests.filter((r) => r.method === "catalogs.watch" && r.files)
        ).length;
      expect(fileWatches).toBe(expectedFileWatches);
      // Issue 2.158: an @-mention owns observation, but has no second
      // publication subscriber. A closed mention releases before navigation.
      const active = (watch: Watch, watches: Watch[]) =>
        (watch.files ? live === "mention" : live !== "closed") &&
        watch === watches.filter((w) => w.files === watch.files).at(-1);
      await expect.poll(async () => {
        const { watches } = await state.observe<{ watches: Watch[] }>();
        return watches.length === accepted.length + fileWatches &&
          watches.filter((w) => w.files).length === fileWatches &&
          watches.every((w) =>
            active(w, watches)
              ? w.releases === 0 && w.unsubscriptions === 0 && !w.aborted
              : w.releases === 1 && w.unsubscriptions === (w.files ? 0 : 1) &&
                w.aborted
          );
      }).toBe(true);
      const { watches } = await state.observe<{ watches: Watch[] }>();
      for (const g of generations) {
        expect(g.hellos).toBe(1);
        expect(g.welcomes).toBe(g.requests.length ? 1 : 0);
        if (!g.welcomes) {
          expect(g.requests).toEqual([]);
          continue;
        }
        const allowed = new Set([
          "catalogs.watch",
          "catalogs.demand",
          "frecency.list",
        ]);
        expect(g.requests.every((r) => allowed.has(r.method))).toBe(true);
        expect(
          g.requests.filter((r) => r.method === "catalogs.watch" && !r.files),
        )
          .toHaveLength(1);
        expect(g.requests.filter((r) => r.method === "frecency.list"))
          .toHaveLength(1);
        const observation = g.requests.filter((r) =>
          r.method === "catalogs.watch" && r.files
        );
        expect(observation.length).toBeLessThanOrEqual(1);
        // Decision 34: four warm kinds, at most one consumer promotion each,
        // plus files/resources on mention. This ceiling is population-independent.
        const warm = ["models", "agents", "commands", "skills"],
          consumers = [...warm, "files", "resources", "project"], // WP9 project chip.
          demands = g.requests.filter((r) => r.method === "catalogs.demand");
        expect(g.requests.filter((r) => !r.files).length).toBeLessThanOrEqual(
          2 + warm.length + consumers.length,
        );
        const intents = new Set<string>();
        for (const r of demands) {
          expect(["warm", "consumer"]).toContain(r.intent);
          expect(r.kinds?.length).toBeGreaterThan(0);
          for (const kind of r.kinds ?? []) {
            expect(r.intent === "warm" ? warm : consumers).toContain(kind);
            const key = `${r.intent}/${kind}`;
            expect(intents.has(key), key).toBe(false);
            intents.add(key);
          }
        }
        expect(g.requests.every((r) => r.directory === state.directory)).toBe(
          true,
        );
      }
      for (const w of watches) {
        expect(w.directory).toBe(state.directory);
        expect(w.acquired).toBe(1);
        expect(w.subscriptions).toBe(w.files ? 0 : 1);
        expect(w.latePublications).toBe(0);
      }
      samples.push({ live, generations, watches });
      return accepted;
    };
    await audit("mention", 1);
    const before = requests().length;
    for (let n = 0; n < 100; n++) {
      await prompt.press("Backspace");
      await prompt.press(String(n % 10));
    }
    expect(requests()).toHaveLength(before);
    await fill("");
    await expect(autocomplete).toHaveCount(0);
    await prompt.click();
    for (let n = 0; n < 100; n++) await page.keyboard.press("Tab");
    const beforeReconnect = await audit("passive", 1);
    await page.evaluate(
      "remainingSockets.filter(socket=>socket.readyState===WebSocket.OPEN).forEach(socket=>socket.close())",
    );
    await expect.poll(() =>
      scaleGenerations(frames).filter((g) => g.welcomes).length
    ).toBeGreaterThan(beforeReconnect.length);
    // 2.187: a welcome and inbox snapshot on an overtaken view do not finish
    // attachment. Join the latest welcomed socket's applied index baseline and
    // inbox/ready for its current view, not a generation the watchdog can retire.
    await expect.poll(() => {
      const socket = frames.filter((event) =>
        event.direction === "received" && event.frame.t === "welcome"
      ).at(-1)?.socket;
      const events = frames.filter((event) => event.socket === socket);
      const sent = events.filter((event) => event.direction === "sent");
      const received = events.filter((event) => event.direction === "received");
      type ViewFrame = {
        t: string;
        epoch?: number;
        rev?: number;
        directory?: string;
        view?: { epoch: number; directory?: string };
      };
      const views = sent.filter((event) =>
        event.frame.t === "hello" || event.frame.t === "view"
      ).map((event) => event.frame as ViewFrame);
      const view = views.at(-1);
      const epoch = view?.view?.epoch ?? view?.epoch;
      const currentDir = view?.t === "hello"
        ? view.view?.directory
        : view?.directory;
      let dirEpoch = epoch;
      for (let i = views.length - 1; i >= 0; i--) {
        const item = views[i];
        const itemDir = item.t === "hello"
          ? item.view?.directory
          : item.directory;
        if (itemDir !== currentDir) break;
        dirEpoch = item.view?.epoch ?? item.epoch;
      }
      const hasCurrent = (t: string) =>
        received.some(({ frame }) =>
          frame.t === t && (frame as ViewFrame).epoch === epoch
        );
      return epoch !== undefined &&
        !received.some(({ frame }) => frame.t === "socket.closed") &&
        received.some(({ frame }) =>
          frame.t === "inbox.snapshot" &&
          ((frame as ViewFrame).epoch ?? -1) >= (dirEpoch ?? 0)
        ) && hasCurrent("view.ready") &&
        received.some(({ frame }) =>
          frame.t === "index.snapshot" &&
          sent.some(({ frame: applied }) =>
            applied.t === "index.applied" &&
            (applied as ViewFrame).epoch === (frame as ViewFrame).epoch &&
            (applied as ViewFrame).rev === (frame as ViewFrame).rev
          )
        );
    }, { timeout: 120_000 }).toBe(true);
    // 2.183 also renders a light in the reachability card. Join the serving
    // connection's own chrome, not a global count of its shared decoration.
    await expect(
      page.locator('button[data-connection="local"]').getByRole("img"),
    )
      .toHaveAttribute("data-connection-state", "connected");
    await audit("passive", 1);
    await state.product("tasks.rename", {
      id: "scale-task-0",
      name: "Current scale task",
    });
    await expect(page.locator("[data-tab=scale-task-0]")).toContainText(
      "Current scale task",
    );
    const newPath = "catalog/group-99/new-after-watch.txt";
    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: { [newPath]: "Watch update" },
    });
    const published = new Promise<void>((resolve) => {
      observePublication = ({ direction, socket, frame }) => {
        const terminal = frame as CatalogFrame;
        if (
          direction !== "received" || terminal.t !== "catalog.chunk" ||
          terminal.kind !== "files" || !terminal.last ||
          socket !==
            frames.filter(({ direction, frame }) =>
              direction === "received" && frame.t === "welcome"
            ).at(-1)?.socket
        ) return;
        const present = frames.some((event) => {
          const chunk = event.frame as CatalogFrame;
          return event.direction === "received" && event.socket === socket &&
            chunk.t === "catalog.chunk" && chunk.kind === "files" &&
            chunk.generation === terminal.generation &&
            chunk.revision === terminal.revision &&
            chunk.items?.some((item) => item.path === newPath);
        });
        if (present) resolve();
      };
    });
    try {
      await fill("@new-after-watch");
      // Opening a new mention owns a new acquisition (2.158). The cold V1
      // listing can still be in flight after chrome and task rename settle.
      await test.step("new file published in the live catalog", () =>
        published);
    } finally {
      observePublication = undefined;
    }
    await expect(autocomplete).toContainText("new-after-watch.txt");
    await audit("mention", 2);
    for (const _ of "new-after-watch") await prompt.press("Backspace");
    await page.keyboard.insertText("candidate-09999");
    await expect(autocomplete).toContainText("candidate-09999.txt");
    await page.keyboard.press("Enter");
    await expect(page.locator(".otk-prompt-pill")).toContainText(
      "candidate-09999.txt",
    );
    await state.queue(["The last complete catalog candidate arrived."]);
    await send(page).click();
    await expect(
      page.locator(".otk-text").filter({
        hasText: "The last complete catalog candidate arrived.",
      }),
    ).toHaveText("The last complete catalog candidate arrived.", {
      timeout: 120_000,
    });
    await expect.poll(async () => {
      const data = await state.observe<
        { entries: { id: string; status: string }[]; requests: unknown[] }
      >();
      return data.entries.find((e) => e.id === target.id)?.status === "idle" &&
        data.requests.some((r) =>
          JSON.stringify(r).includes("Private candidate 9999 contents")
        );
    }).toBe(true);
    const original = await state.observe<
        { frames: { t: string; entries?: unknown[] }[] }
      >(),
      baselineCount =
        original.frames.filter((f) => f.t === "index.snapshot").length;
    await state.controller.call("scenario", {
      lease: state.lease.lease,
      action: "hold",
    });
    await expect.poll(async () => {
      const { frames } = await state.observe<
        { frames: { t: string; entries?: unknown[] }[] }
      >();
      const snapshots = frames.filter((f) => f.t === "index.snapshot");
      return snapshots.length > baselineCount &&
        snapshots.at(-1)?.entries?.length === 0;
    }).toBe(true);
    const final = await state.observe<{ frames: { t: string }[] }>();
    expect(final.frames.filter((f) => f.t === "inbox.snapshot")).toHaveLength(
      1,
    );
    const renderedTasks = await page.locator(".otk-task-list [data-tab]")
      .count();
    await page.close();
    await audit("closed", 2);
    await info.attach("population-control-measurements", {
      body: JSON.stringify({
        counts: initial.counts,
        tasks: 251,
        files: 10000,
        paintMs,
        localEdits: 100,
        localCycles: 100,
        additionalCatalogRequests: requests().length - before,
        samples,
        renderedTasks,
        completeCandidateAtProvider: true,
        initialInboxBaselines: 1,
        server: await state.observe(),
      }),
      contentType: "application/json",
    });
  },
);
