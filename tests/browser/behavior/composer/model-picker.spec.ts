// SPDX-License-Identifier: LGPL-3.0-only
// Native picker behavior, shared row semantics and retained action focus.
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/composer.ts";

test.use({ profile: "composer-pickers" });

test.describe("delayed stock native catalogs", () => {
  test.use({ profile: "delayed-native-read" });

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
      await modelTrigger.click();
      await expect(status).toHaveText("Loading models...");
      await expect(search).toHaveCount(0);
      await expect(model.getByRole("listbox")).toHaveCount(0);
      await observed(
        nativeVersion.startsWith("2.") ? "/api/model" : "/config/providers",
      );
      await info.attach("cold-loading", {
        body: await page.screenshot(),
        contentType: "image/png",
      });
      await control("release");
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
      await expect.poll(() =>
        frames.received.slice(restartAt).some((frame) =>
          frame.t === "catalog.chunk" && frame.kind === "models" &&
          frame.last && frame.state === "refreshing"
        )
      ).toBe(true);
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
      await retry.click();
      await expect.poll(() =>
        frames.sent.slice(retryAt).some(({ frame }) =>
          frame.method === "catalogs.refresh"
        )
      ).toBe(true);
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

test("composer.v1-cold-model-picker-demands-before-warm-idle", {
  tag: ["@composer", "@isolated"],
}, async ({ isolatedState: state, page }, info) => {
  const v1 = state.controller.info!.version.startsWith("1.");
  const session = await state.native<{ id: string }>("/session", "POST", {
    title: "Cold picker model labels",
    messages: [{
      model: { providerID: "fake2", modelID: "scripted" },
      parts: [{ type: "text", text: "Remember the native model choice" }],
    }],
  });
  const trigger = ".otk-model-picker:not([inert] *) > button",
    picker = page.locator(".otk-model-picker:not([inert] *)"),
    frames = await wire(page);
  await page.addInitScript((selector) => {
    document.addEventListener("click", (event) => {
      if (
        event.isTrusted && event.target instanceof Element &&
        event.target.closest(selector)
      ) performance.mark("otk-model-picker-click");
    }, true);
  }, trigger);
  let catalogAt: number | undefined, clickAt: number | undefined;
  // Delay delivery only, not backend work. That keeps the composer unresolved
  // until we can observe both the explicit demand and the subsequent labels.
  frames.hold((frame) => {
    const models = frame.t === "catalog.chunk" && frame.kind === "models" &&
      frame.directory === state.directory;
    if (models && frame.last) catalogAt ??= performance.now();
    return models;
  });
  const modelDemands = () =>
    frames.sent.filter(({ frame }) =>
      frame.method === "catalogs.demand" &&
      frame.params?.directory === state.directory &&
      Array.isArray(frame.params.kinds) && frame.params.kinds.includes("models")
    );
  const consumer = () =>
    modelDemands().find(({ frame }) => frame.params?.intent === "consumer");
  try {
    await page.goto(`${state.url}/#/local/${session.id}`);
    const provider = picker.locator(".otk-composer-provider"),
      model = picker.locator(".otk-composer-model-name");
    await expect(provider).toHaveText("fake2");
    await expect(model).toHaveText("scripted");
    expect(consumer()).toBeUndefined();
    await page.locator(trigger).click();
    const clickEpoch = await page.evaluate(() =>
      performance.timeOrigin +
      performance.getEntriesByName("otk-model-picker-click")[0].startTime
    );
    clickAt = clickEpoch - performance.timeOrigin;
    await expect.poll(() => !!consumer()).toBe(true);
    await expect(picker.getByRole("combobox")).toHaveCount(0);
    await expect(picker.getByRole("option")).toHaveCount(0);
    await expect(picker.locator("[role=status]")).toHaveText(
      "Loading models...",
    );
    await expect(page.locator(trigger)).not.toHaveAccessibleDescription(
      /loading/i,
    );
    expect(consumer()!.frame.params).toMatchObject({
      intent: "consumer",
      kinds: ["models"],
    });
    await expect.poll(() => catalogAt).not.toBeUndefined();
    if (v1) {
      // The stock request-free interval is 2000 ms. A consumer cannot wait
      // for a fresh idle interval, nor satisfy this check from a warm result
      // that already arrived before the click. V2 has no such warm gate.
      const warmIdleMs = 2_000;
      const warm = modelDemands().find(({ frame }) =>
        frame.params?.intent === "warm"
      );
      expect(warm?.time, "Automatic model demand precedes the picker click")
        .toBeLessThanOrEqual(clickAt);
      expect.soft(consumer()!.time - clickAt, "Click to model demand (ms)")
        .toBeLessThan(warmIdleMs);
      expect.soft(catalogAt!, "Consumer demand precedes model publication")
        .toBeGreaterThanOrEqual(consumer()!.time);
      expect.soft(catalogAt! - clickAt, "Click to model publication (ms)")
        .toBeLessThan(warmIdleMs);
    }
    await expect(model).toHaveText("scripted");
    frames.release();
    await expect(picker.getByRole("combobox")).toBeFocused();
    await expect(picker.locator("[role=option]").first()).toBeVisible();
    await expect(provider).toHaveText("Second fixture provider");
    await expect(model).toHaveText("Scripted with variants");
  } finally {
    frames.release();
    const elapsed = (at?: number) =>
      at === undefined || clickAt === undefined ? null : at - clickAt;
    await info.attach("model-picker-demand", {
      body: JSON.stringify({
        clickToConsumerMs: elapsed(consumer()?.time),
        clickToCatalogMs: elapsed(catalogAt),
        demands: modelDemands().map(({ frame, time }) => ({
          params: frame.params,
          clickToDemandMs: elapsed(time),
        })),
      }),
      contentType: "application/json",
    });
  }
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
    const completeKinds = () =>
      [
        ...new Set(
          frames.received.filter((frame) =>
            frame.t === "catalog.chunk" && frame.last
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
      directory: state.directory,
      kinds: ["project"], // WP9: the project chip reads its native facts.
      intent: "consumer",
    }, {
      directory: state.directory,
      kinds: ["models", "agents", "commands", "skills"],
      intent: "warm",
    }]));
    await prompt(page).fill("@pk2-demand");
    await expect(page.locator(".otk-autocomplete")).toContainText(
      "pk2-demand.txt",
    );
    expect(demands()).toContainEqual({
      directory: state.directory,
      kinds: ["files"],
      intent: "consumer",
    });
    expect(completeKinds()).toContain("files");
    const resources = frames.received.some((frame) =>
      frame.t === "welcome" &&
      (frame.sidecar as { harness: { capabilities?: string[] } }).harness
        .capabilities?.includes("resources")
    );
    if (resources) {
      expect(demands()).toContainEqual({
        directory: state.directory,
        kinds: ["resources"],
        intent: "consumer",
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
            values: { models?: { state: string } };
          };
          if (catalog.directory === state.directory) {
            ready = catalog.values.models?.state === "ready";
          }
        } else if (
          frame.t === "catalog.chunk" && frame.directory === state.directory &&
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
    ).toEqual([{ directory: state.directory, kinds: ["models"] }]);
    await expect(picker.locator("[role=status]")).toHaveCount(0);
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
      { directory: state.directory, kinds: ["models"] },
      { directory: state.directory, kinds: ["skills"] },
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
      { directory: state.directory },
      { directory: state.directory, files: true },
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
