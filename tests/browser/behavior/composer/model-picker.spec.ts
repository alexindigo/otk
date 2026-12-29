// SPDX-License-Identifier: LGPL-3.0-only
// Native picker behavior, shared row semantics and retained action focus.
import type { ServerFrame } from "@otk/protocol";
import type { Page } from "@playwright/test";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";
import { settleComposerLayout } from "../../pages/notice-geometry.ts";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";

test.use({ profile: "composer-pickers" });

/** 2.388: lose every models value on the catalog stream, and nothing else. */
async function loseModelChunks(page: Page) {
  const lost: ServerFrame[] = [];
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const frame = parseWsTestFrame<ServerFrame>(message);
      if (frame.t === "catalog.chunk" && frame.kind === "models") {
        lost.push(frame);
        return;
      }
      socket.send(message);
    });
  });
  return lost;
}

test.describe("delayed stock native catalogs", () => {
  test.use({ profile: "delayed-native-read" });

  test("composer.v1-cold-model-picker-demands-before-warm-idle", {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Cold picker model labels",
      messages: [{
        model: { providerID: "fake2", modelID: "scripted" },
        parts: [{ type: "text", text: "Remember the native model choice" }],
      }],
    });
    const picker = page.locator(".otk-model-picker:not([inert] *)");
    const trigger = picker.getByRole("button", { name: /^Model:/ });
    const provider = picker.locator(".otk-composer-provider");
    const model = picker.locator(".otk-composer-model-name");
    const search = picker.getByRole("combobox");
    const status = picker.getByRole("status");
    const frames = await wire(page);
    const release = (target: "delayed-native-read" | "delayed-native-agents") =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        target,
        action: "release",
      });
    const modelDemands = () =>
      frames.sent.map(({ frame }) => frame).filter((frame) =>
        frame.method === "catalogs.demand" &&
        frame.params?.directory === state.directory &&
        Array.isArray(frame.params.kinds) &&
        frame.params.kinds.includes("models")
      );
    const complete = () =>
      frames.received.some((frame) =>
        frame.t === "catalog.chunk" && frame.kind === "models" &&
        frame.directory === state.directory && frame.last === true
      );
    const nativePath = state.controller.info!.version.startsWith("1.")
      ? "/config/providers"
      : "/api/model";
    try {
      await release("delayed-native-agents");
      await page.goto(`${state.url}/#/local/${session.id}`);
      await expect(provider).toHaveText("fake2");
      await expect(model).toHaveText("scripted");
      await expect.poll(() =>
        modelDemands().map((frame) => frame.params?.intent)
      )
        .toEqual(["warm"]);
      await trigger.click();
      // Keep the native response held until we've seen the click demand. The
      // worker's idle/admission contract is covered by digest-model-warm_test.ts;
      // the browser must not wait for the warm result to ask for models.
      await expect.poll(() =>
        modelDemands().map((frame) => frame.params?.intent)
      )
        .toEqual(["warm", "consumer"]);
      expect(modelDemands()[1].params).toMatchObject({ kinds: ["models"] });
      await expect(status).toHaveText("Loading models...");
      await expect(search).toHaveCount(0);
      await expect(picker.getByRole("option")).toHaveCount(0);
      await expect(trigger).not.toHaveAccessibleDescription(/loading/i);
      await expect.poll(async () => {
        const facts = await state.observe<{ transport?: { held: string[] } }>({
          fields: ["transport"],
        });
        return facts.transport?.held;
      }).toContain(nativePath);
      expect(complete()).toBe(false);
      await expect(model).toHaveText("scripted");

      await release("delayed-native-read");
      await expect.poll(complete).toBe(true);
      await expect(status).toBeHidden();
      await expect(search).toBeFocused();
      await expect(picker.getByRole("option").first()).toBeVisible();
      await expect(provider).toHaveText("Second fixture provider");
      await expect(model).toHaveText("Scripted with variants");
    } finally {
      await release("delayed-native-read");
    }
  });

  test("composer.cold-native-choice-state-and-restart", {
    tag: ["@composer", "@isolated"],
  }, async ({ isolatedState: state, page }, info) => {
    const nativeVersion = state.controller.info!.version;
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Delayed native catalog",
    });
    const url = `${state.url}/#/local/${session.id}`;
    const control = (
      action: "hold" | "release" | "fail" | "succeed",
      agents = false,
    ) =>
      state.controller.call("scenario", {
        lease: state.lease.lease,
        target: agents ? "delayed-native-agents" : "delayed-native-read",
        action,
      });
    const model = page.locator(".otk-model-picker:not([inert] *)");
    const agent = page.locator(".otk-agent-picker:not([inert] *)");
    const modelTrigger = model.getByRole("button", { name: /^Model:/ });
    const agentTrigger = agent.getByRole("button", { name: /^Agent:/ });
    const search = model.getByRole("combobox");
    const status = model.getByRole("status");
    const frames = await wire(page);
    const nativePath = nativeVersion.startsWith("2.")
      ? "/api/model"
      : "/config/providers";
    const settledComposer = async () => {
      await expect(prompt(page)).toBeVisible();
      await expect(
        page.getByRole("region", { name: "Transcript", exact: true }),
      )
        .toHaveAttribute("aria-busy", "false");
    };
    const modelComplete = (since = 0, refreshing = false) =>
      frames.received.slice(since).some((frame) =>
        frame.t === "catalog.chunk" && frame.kind === "models" &&
        frame.directory === state.directory && frame.last === true &&
        (frame.state === "refreshing") === refreshing
      );
    const observed = (path: string) =>
      expect.poll(async () => {
        const facts = await state.observe<{ transport?: { held: string[] } }>({
          fields: ["transport"],
        });
        return facts.transport?.held;
      }).toContain(path);
    try {
      await control("release", true);
      await page.goto(url);
      // The model response is held independently of session admission. Open
      // the real composer, not its still-hydrating face on the initial route.
      await settledComposer();
      await observed(nativePath);
      expect(modelComplete()).toBe(false);
      await modelTrigger.click();
      await expect(modelTrigger).toHaveAttribute("aria-expanded", "true");
      await expect(status).toHaveText("Loading models...");
      await expect(search).toHaveCount(0);
      await expect(model.getByRole("listbox")).toHaveCount(0);
      await info.attach("cold-loading", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await control("release");
      await expect.poll(() => modelComplete()).toBe(true);
      await expect(search).toBeFocused();
      await search.fill("Plain model");
      const plain = model.getByRole("listbox").getByRole("button", {
        name: /^Plain model\b/i,
      });
      await plain.click();
      await expect(modelTrigger).toHaveAccessibleName(
        /Plain model.*Draft choice/i,
      );
      await agentTrigger.click();
      await agent.getByRole("listbox").getByRole("button", { name: /^Plan\b/i })
        .click();
      await expect(agentTrigger).toHaveAccessibleName(/plan.*Draft choice/i);
      await prompt(page).focus();
      await page.keyboard.press("Tab");
      await expect(agentTrigger).toHaveAccessibleName(/build.*Draft choice/i);

      await control("hold");
      const restartAt = frames.received.length;
      await state.controller.call("restart", {
        lease: state.lease.lease,
        target: "sidecar",
      });
      await page.goto(url);
      await settledComposer();
      await expect.poll(() => modelComplete(restartAt, true)).toBe(true);
      expect(modelComplete(restartAt)).toBe(false);
      await modelTrigger.click();
      await expect(status).toHaveText("Updating...");
      await search.fill("Plain model");
      await expect(plain).toBeVisible();
      await info.attach("last-good", {
        body: await page.screenshot(),
        contentType: "image/png",
      });

      await control("fail");
      await control("release");
      const retry = model.getByRole("button", { name: "Retry" });
      await expect(retry).toBeVisible();
      await expect(search).toHaveCount(0);
      await page.keyboard.press("Escape");
      await modelTrigger.click();
      await expect(
        page.locator(".otk-toast").filter({
          hasText: /Loading models|Reading.*catalog/i,
        }),
      ).toBeVisible();
      await control("succeed");
      const retryAt = frames.sent.length;
      const retryPublication = frames.received.length;
      await retry.click();
      await expect.poll(() =>
        frames.sent.slice(retryAt).some(({ frame }) =>
          frame.method === "catalogs.refresh"
        )
      ).toBe(true);
      await expect.poll(() => modelComplete(retryPublication)).toBe(true);
      await expect(search).toBeVisible();
      await search.fill("Plain model");
      await expect(plain).toBeVisible();
    } finally {
      await info.attach("catalog-publication-order", {
        body: JSON.stringify(frames.received.flatMap<object>((frame) => {
          if (frame.t === "catalog.chunk") {
            return [{
              kind: frame.kind,
              state: frame.state,
              last: frame.last,
              generation: frame.generation,
              revision: frame.revision,
            }];
          }
          if (frame.t === "catalog.snapshot") {
            return [{ catalog: frame.catalog }];
          }
          return [];
        })),
        contentType: "application/json",
      });
      await control("succeed");
      await control("release");
      await control("release", true);
    }
  });

  test(
    "composer.model-picker-retries-a-failed-read-when-stream-values-are-lost",
    {
      tag: ["@composer", "@isolated"],
    },
    async ({ isolatedState: state, page }, info) => {
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Failed read behind a lossy stream",
      });
      const control = (
        action: "release" | "fail" | "succeed",
        agents = false,
      ) =>
        state.controller.call("scenario", {
          lease: state.lease.lease,
          target: agents ? "delayed-native-agents" : "delayed-native-read",
          action,
        });
      const picker = page.locator(".otk-model-picker:not([inert] *)");
      const lost = await loseModelChunks(page);
      try {
        await control("release", true);
        await page.goto(`${state.url}/#/local/${session.id}`);
        await expect(prompt(page)).toBeVisible();
        await picker.getByRole("button", { name: /^Model:/ }).click();
        await expect(picker.getByRole("status")).toHaveText(
          "Loading models...",
        );
        await control("fail");
        await control("release");
        const retry = picker.getByRole("button", { name: "Retry" });
        await expect(retry).toBeVisible();
        await info.attach("failed-read", {
          body: await page.screenshot(),
          contentType: "image/png",
        });
        await control("succeed");
        await retry.click();
        await expect(picker.getByRole("option").first()).toBeVisible();
        await expect(retry).toHaveCount(0);
        expect(lost.length).toBeGreaterThan(0);
      } finally {
        await control("succeed");
        await control("release");
        await control("release", true);
      }
    },
  );
});

test("composer.model-picker-fills-when-the-stream-loses-its-models", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Models lost on the catalog stream",
  });
  const lost = await loseModelChunks(page);
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(prompt(page)).toBeVisible();
  const picker = page.locator(".otk-model-picker:not([inert] *)");
  await picker.getByRole("button", { name: /^Model:/ }).click();
  // The list was sent and lost before the outcome is judged.
  await expect.poll(() => lost.length).toBeGreaterThan(0);
  await expect(picker.getByRole("option").first()).toBeVisible();
  await expect(picker.getByText("Loading models...", { exact: true }))
    .toHaveCount(0);
  await info.attach("models-after-lost-stream", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
});

test("composer.first-load-carries-the-models-once", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "One copy of the model list",
  });
  const frames = await wire(page);
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(prompt(page)).toBeVisible();
  const demands = () =>
    frames.sent.map(({ frame }) => frame).filter((frame) =>
      frame.method === "catalogs.demand" &&
      (frame.params?.kinds as string[]).includes("models")
    );
  const answers = () =>
    frames.received.filter((frame) =>
      frame.t === "request.result" &&
      demands().some(({ ref }) => ref!.key === frame.ref?.key)
    );
  await expect.poll(() => answers().length).toBeGreaterThan(0);
  const picker = page.locator(".otk-model-picker:not([inert] *)");
  await picker.getByRole("button", { name: /^Model:/ }).click();
  await expect(picker.getByRole("option").first()).toBeVisible();
  const chunks = frames.received.filter((frame) =>
    frame.t === "catalog.chunk" && frame.kind === "models"
  );
  const bytes = (value: unknown) => JSON.stringify(value).length;
  const catalogFrames = frames.received.filter((frame) =>
    frame.t.startsWith("catalog.")
  );
  await info.attach("catalog-bytes", {
    body: JSON.stringify({
      models: bytes(chunks),
      stream: bytes(catalogFrames),
      answers: bytes(answers()),
      transfers: new Set(chunks.map((frame) => frame.transfer)).size,
    }),
    contentType: "application/json",
  });
  await info.attach("catalog-frames", {
    body: JSON.stringify({ sent: frames.sent, received: frames.received }),
    contentType: "application/json",
  });
  expect(demands()).toHaveLength(1);
  expect(answers().map((frame) => JSON.stringify(frame.outcome))).toEqual([
    expect.not.stringContaining('"items"'),
  ]);
});

test("composer.picker-first-frame-with-held-catalog-refresh", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Published model choices",
  });
  const frames = await wire(page);
  const selector = ".otk-model-picker:not([inert] *) > button";
  const hold = (action: "hold" | "release") =>
    state.controller.call("scenario", {
      lease: state.lease.lease,
      target: "model-catalog",
      action,
    });
  await page.addInitScript((selector) => {
    document.addEventListener("click", (event) => {
      if (!event.isTrusted || !(event.target instanceof Element)) return;
      const picker = event.target.closest(selector)?.parentElement;
      if (!picker) return;
      const start = performance.now();
      requestAnimationFrame(() => {
        const panel = picker.querySelector(":popover-open");
        const choice = panel?.querySelector('[role="option"]');
        const status = panel?.querySelector('[role="status"]');
        performance.mark("held-model-picker-first-frame", {
          detail: {
            ms: performance.now() - start,
            visibleChoice: !!choice?.getClientRects().length,
            status: status?.textContent,
          },
        });
      });
    }, true);
  }, selector);
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "models" && frame.last &&
      frame.directory === state.directory
    )
  ).toBe(true);
  const start = frames.received.length;
  await hold("hold");
  try {
    await expect.poll(() =>
      frames.received.slice(start).some((frame) =>
        frame.t === "catalog.snapshot" &&
        (frame.catalog as { values?: { models?: { state: string } } })
            ?.values?.models?.state === "digesting"
      )
    ).toBe(true);
    const sent = frames.sent.length;
    await page.locator(selector).click();
    await page.waitForFunction(() =>
      performance.getEntriesByName("held-model-picker-first-frame").length ===
        1
    );
    const first = await page.evaluate(() => {
      const mark = performance.getEntriesByName(
        "held-model-picker-first-frame",
      )[0] as PerformanceMark;
      return mark.detail;
    });
    await info.attach("held-model-picker-first-frame", {
      body: JSON.stringify(first),
      contentType: "application/json",
    });
    expect(first).toMatchObject({ visibleChoice: true, status: "Updating..." });
    expect(
      frames.sent.slice(sent).filter(({ frame }) =>
        frame.method === "catalogs.demand" &&
        (frame.params?.kinds as string[] | undefined)?.includes("models")
      ),
    ).toEqual([]);
    expect(
      frames.received.slice(start).some((frame) =>
        frame.t === "catalog.chunk" && frame.kind === "models" && frame.last
      ),
    ).toBe(false);
  } finally {
    await hold("release");
  }
  await expect.poll(() =>
    frames.received.slice(start).some((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "models" && frame.last
    )
  ).toBe(true);
});

test("composer.catalog-demand-warms-the-selected-native-working-folder", {
  tag: ["@composer", "@load", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const directory = `${state.directory}/nested`;
  await state.controller.call("writeProjectFiles", {
    lease: state.lease.lease,
    files: { "nested/pk2-folder.txt": "Nested folder" },
  });
  const session = await state.product("session.create", {
    directory,
    title: "Nested catalog demand",
  });
  const frames = await wire(page);
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(prompt(page)).toBeVisible();
  await expect.poll(() =>
    [
      ...new Set(
        frames.received.filter((frame) =>
          frame.t === "catalog.chunk" && frame.directory === directory &&
          frame.last &&
          ["agents", "commands", "models", "skills"].includes(
            String(frame.kind),
          )
        ).map((frame) => frame.kind),
      ),
    ].sort()
  ).toEqual(["agents", "commands", "models", "skills"]);
  expect(
    frames.sent.some(({ frame }) =>
      frame.method === "catalogs.demand" &&
      frame.params?.directory === directory && frame.params?.intent === "warm"
    ),
  ).toBe(true);
  const picker = page.locator(".otk-model-picker:not([inert] *)");
  await picker.locator(":scope > button").click();
  await expect(picker.locator("[role=option]").first()).toBeVisible();
});
test(
  "composer.catalog-demand-warms-current-choices-and-discovers-files-on-mention",
  {
    tag: ["@composer", "@load", "@isolated"],
  },
  async ({ isolatedState: state, page }) => {
    const session = await state.native<{ id: string }>("/session", "POST", {
      title: "Catalog demand",
    });
    await state.controller.call("writeProjectFiles", {
      lease: state.lease.lease,
      files: { "pk2-demand.txt": "Mention-only discovery" },
    });
    const frames = await wire(page);
    await page.goto(`${state.url}/#/local/${session.id}`);
    await expect(prompt(page)).toBeVisible();
    const route = { directory: state.directory, instance: "host" };
    const completeKinds = () =>
      [
        ...new Set(
          frames.received.filter((frame) =>
            frame.t === "catalog.chunk" && frame.last &&
            frame.instance === route.instance &&
            frame.directory === route.directory
          ).map((frame) => frame.kind),
        ),
      ].sort();
    // Pending-question authority has an independent consumer on V1. It is not
    // choice warm-up and must not be suppressed with unused optional catalogs.
    await expect.poll(() =>
      completeKinds().filter((kind) =>
        ["agents", "commands", "models", "skills"].includes(String(kind))
      )
    ).toEqual([
      "agents",
      "commands",
      "models",
      "skills",
    ]);
    for (const kind of ["files", "resources", "resourceTemplates", "config"]) {
      expect(completeKinds()).not.toContain(kind);
    }
    const demands = () =>
      frames.sent.filter(({ frame }) =>
        frame.t === "request" && frame.method === "catalogs.demand"
      ).map(({ frame }) => frame.params);
    expect(demands()).toHaveLength(2);
    expect(demands()).toEqual(expect.arrayContaining([{
      ...route,
      kinds: ["project"], // WP9: the project chip reads its native facts.
      intent: "consumer",
      streamed: true,
    }, {
      ...route,
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
      streamed: true,
    }]));
    await prompt(page).fill("@pk2-demand");
    await expect(page.locator(".otk-autocomplete")).toContainText(
      "pk2-demand.txt",
    );
    expect(demands()).toContainEqual({
      ...route,
      kinds: ["files"],
      intent: "consumer",
      streamed: true,
    });
    expect(completeKinds()).toContain("files");
    const resources = frames.received.some((frame) =>
      frame.t === "welcome" &&
      (frame.sidecar as { harness: { capabilities?: string[] } }).harness
        .capabilities?.includes("resources")
    );
    if (resources) {
      expect(demands()).toContainEqual({
        ...route,
        kinds: ["resources"],
        intent: "consumer",
        streamed: true,
      });
    } else expect(completeKinds()).not.toContain("resources");
    expect(completeKinds()).not.toContain("resourceTemplates");
    await prompt(page).fill("");
    // A native refresh can invalidate choices during the mention flow. Require
    // the current model generation to be ready before testing a cached open.
    await expect.poll(() => {
      let ready = false;
      for (const frame of frames.received) {
        if (frame.t === "catalog.snapshot") {
          const catalog = frame.catalog as {
            directory: string;
            instance: string;
            values: { models?: { state: string } };
          };
          if (
            catalog.directory === route.directory &&
            catalog.instance === route.instance
          ) {
            ready = catalog.values.models?.state === "ready";
          }
        } else if (
          frame.t === "catalog.chunk" && frame.directory === route.directory &&
          frame.instance === route.instance &&
          frame.kind === "models" && frame.last
        ) ready = true;
      }
      return ready;
    }).toBe(true);
    const before = demands().length;
    const picker = page.locator(".otk-model-picker:not([inert] *)");
    await picker.locator(":scope > button").click();
    await expect(picker.locator("[role=option]").first()).toBeVisible();
    expect(demands()).toHaveLength(before);
    await picker.locator(".otk-picker-status button").click();
    await expect.poll(() =>
      frames.sent.filter(({ frame }) => frame.method === "catalogs.refresh")
        .map(({ frame }) => frame.params)
    ).toEqual([{ ...route, kinds: ["models"] }]);
    // CodeRabbit #391: the polite live region stays mounted; once settled it
    // must not expose a visible loading status when choices are available.
    await expect(picker.locator("[role=status]:visible")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await prompt(page).fill("/skills");
    await prompt(page).press("Enter");
    await expect(page.getByRole("combobox", { name: "Search skills" }))
      .toBeVisible();
    await page.locator(".otk-skills-picker .otk-picker-status button").click();
    await expect.poll(() =>
      frames.sent.filter(({ frame }) => frame.method === "catalogs.refresh")
        .map(({ frame }) => frame.params)
    ).toEqual([
      { ...route, kinds: ["models"] },
      { ...route, kinds: ["skills"] },
    ]);
    await expect(page.locator(".otk-skills-picker [role=status]")).toHaveCount(
      0,
    );
    // Issue 2.158: one passive directory subscription plus the mention's
    // temporary file observer, which must not survive the cleared mention.
    const watches = frames.sent.filter(({ frame }) =>
      frame.method === "catalogs.watch"
    ).map(({ frame }) => frame);
    expect(watches.map((frame) => frame.params)).toEqual([
      route,
      { ...route, files: true },
    ]);
    expect(
      frames.sent.filter(({ frame }) => frame.t === "request.release")
        .flatMap(({ frame }) => frame.refs as { key: string }[]).filter((
          { key },
        ) => watches.some((watch) => watch.ref?.key === key)).map(({ key }) =>
          key
        ),
    ).toEqual([watches[1].ref!.key]);
  },
);
test("composer.model-picker-warm-before-open-and-independent-candidate", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  test.setTimeout(120000);
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "INV-P picker observations",
  });
  const frames = await wire(page), start = performance.now();
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(prompt(page)).toBeVisible();
  const promptVisibleMs = performance.now() - start;
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "catalog.chunk" && frame.kind === "models" && frame.last
    )
  ).toBe(true);
  const modelsBeforeOpenMs = performance.now() - start;
  const requestCount = () =>
    frames.sent.filter(({ frame }) =>
      frame.t === "request" &&
      /^(catalogs\.|models\.list)/.test(String(frame.method))
    ).length;
  const before = requestCount(),
    picker = page.locator(".otk-model-picker:not([inert] *)");
  await picker.locator(":scope > button").click();
  const rows = picker.locator("[role=option]");
  await expect(rows.first()).toBeVisible();
  await expect(picker.locator(".otk-picker-status button")).toHaveText(
    "Refresh",
  );
  expect(await picker.locator("h3").allTextContents()).not.toContain("Refresh");
  const selected = picker.locator("[role=option][aria-selected=true]");
  await expect(selected).toHaveCount(1);
  const committed = await selected.getAttribute("data-picker-key");
  // Choose a different identity, not an element index coupled to provider order.
  const otherKey = await rows.evaluateAll(
    (elements, current) =>
      elements.find((el) => el.getAttribute("data-picker-key") !== current)
        ?.getAttribute("data-picker-key"),
    committed,
  );
  expect(otherKey).toBeTruthy();
  const other = picker.locator(`[data-picker-key=${JSON.stringify(otherKey)}]`);
  await other.hover();
  await expect(other).toHaveClass(/is-highlighted/);
  await expect(selected).toHaveAttribute("data-picker-key", committed!);
  await expect(picker.locator("[role=option].is-highlighted")).toHaveCount(1);
  expect(requestCount()).toBe(before);
  const geometry = await picker.evaluate((root) => {
    const fact = (el: Element) => {
      const style = getComputedStyle(el), rect = el.getBoundingClientRect();
      return {
        text: el.textContent?.trim(),
        role: el.getAttribute("role"),
        classes: el.className,
        color: style.color,
        background: style.backgroundColor,
        weight: style.fontWeight,
        size: style.fontSize,
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
      };
    };
    return {
      headings: Array.from(root.querySelectorAll("h3"), fact),
      selected: Array.from(root.querySelectorAll(".is-selected"), fact),
      highlighted: Array.from(root.querySelectorAll(".is-highlighted"), fact),
      refresh: fact(root.querySelector(".otk-picker-status button")!),
    };
  });
  await info.attach("inv-p-observations", {
    body: JSON.stringify(
      {
        nativeVersion: info.project.name,
        promptVisibleMs,
        modelsBeforeOpenMs,
        catalogRequests: frames.sent.filter(({ frame }) =>
          /^(catalogs\.|models\.list)/.test(String(frame.method))
        ).map(({ frame, time }) => ({
          method: frame.method,
          ms: time - start,
        })),
        geometry,
      },
      null,
      2,
    ),
    contentType: "application/json",
  });
  await page.screenshot({
    path: info.outputPath("inv-p-picker.png"),
    fullPage: true,
  });
  await page.keyboard.press("End");
  await expect(selected).toHaveAttribute("data-picker-key", committed!);
  await expect(picker.locator("[role=option].is-highlighted")).toHaveCount(1);
  const search = picker.locator("input[type=search]");
  const active = async () => {
    const id = await search.getAttribute("aria-activedescendant");
    const row = page.locator(`[id=${JSON.stringify(id)}]`);
    await expect(row).toBeVisible();
    await expect(row).toHaveClass(/is-highlighted/);
    return row;
  };
  await search.press("Home");
  await active();
  await search.press("End");
  const end = await active();
  await expect(end).toHaveAttribute("aria-setsize", /\d+/);
  const group = end.locator("..");
  await expect(group).toHaveAttribute("role", "group");
  await expect(group).toHaveAttribute("aria-label", /.+/);
  // An action keeps its keyed row and focus when favourite regrouping moves it.
  const action = end.locator(".otk-picker-action");
  await action.focus();
  const label = await action.getAttribute("aria-label");
  await action.press("Enter");
  await expect(action).toBeFocused();
  await expect(action).not.toHaveAttribute("aria-label", label!);
  await expect(picker.locator("[aria-selected=true]")).toHaveAttribute(
    "data-picker-key",
    committed!,
  );
  // Rapid query replacement retires older reveal requests, including no matches.
  await search.fill("missing-picker-fixture");
  await expect(picker.locator(".otk-picker-empty")).toHaveText("No matches.");
  await search.fill("Scripted");
  await active();
  await search.fill("");
  await active();
  await page.keyboard.press("Escape");
  await picker.locator(":scope > button").click();
  expect(requestCount()).toBe(before);
});

test("composer.model-picker-beside-unavailable-instance", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  // 2.214: live advertised a needs-recovery "Legacy Other" beside the one
  // serving instance, so the browser named its target on each catalog lease.
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      const frame = parseWsTestFrame<ServerFrame>(message);
      if (frame.t !== "welcome" || !frame.roster) return socket.send(message);
      socket.send(JSON.stringify({
        ...frame,
        roster: {
          ...frame.roster,
          instances: [...frame.roster.instances, {
            id: "other",
            kind: "opencode-in-docker",
            version: "",
            label: "Legacy Other",
            status: "reconnecting",
            capabilities: [],
          }],
        },
      }));
    });
  });
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Picker beside an unavailable instance",
  });
  await page.goto(`${state.url}/#/local/${session.id}`);
  await expect(page.locator(".otk-session-view.is-empty:not([inert] *)"))
    .toBeVisible();
  await settleComposerLayout(page);
  const picker = page.locator(".otk-model-picker:not([inert] *)");
  await picker.getByRole("button", { name: /^Model:/ }).click();
  await expect(picker.getByRole("option").first()).toBeVisible();
  await expect(picker.getByText("Loading models...", { exact: true }))
    .toHaveCount(0);
});
