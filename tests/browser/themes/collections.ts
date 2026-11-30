// SPDX-License-Identifier: LGPL-3.0-only
import { caretGeometry, expectPrompt, promptBox } from "../support/prompt.ts";
import type { CDPSession, Locator, Page } from "@playwright/test";
import { expect, test } from "@playwright/test";
import type { Preferences } from "@otk/protocol";
import type { TestState } from "../fixtures/test-state.ts";
import type { wire } from "../fixtures/wire.ts";
import { controlledRegion } from "../contracts/disclosure-contract.ts";
import { composerSettings, liveButtons } from "../pages/prompt-footer.ts";
import { selectionGeometry } from "../../support/selection-geometry.ts";
import { fixedContent, workReply } from "./content.ts";
import {
  expectPrimaryBlocked,
  expectRuleThree,
  send,
} from "../pages/primary-action.ts";
import {
  openWork,
  revealAcquired as reveal,
  revealTool,
  workPanel,
} from "../pages/transcript.ts";

interface Theme {
  id: string;
}
interface Inputs {
  state: TestState;
  page: Page;
  cdp: CDPSession;
  themes: Theme[];
  native: { url: string; emptyID: string };
  content: { sessionID: string };
  scenes: string;
  traffic: Awaited<ReturnType<typeof wire>>;
  paint(theme: Theme): Promise<void>;
  shot(name: string): Promise<void>;
}
async function frames(page: Page) {
  await page.evaluate(() =>
    document.fonts.ready.then(() =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
    )
  );
}
export async function composerAccessories(
  page: Page,
  theme: Theme,
  shot: Inputs["shot"],
) {
  // Every width scene owns its layout independently of preceding full panels.
  if (
    await page.locator(".otk-project-inbox").getAttribute("data-collapsed") ===
      "false"
  ) await page.locator(".otk-corner-left").click();
  if (await page.locator(".otk-right-panel").isVisible()) {
    await page.locator(".otk-corner-right").click();
  }
  await expect(page.locator(".otk-project-inbox")).toHaveAttribute(
    "data-collapsed",
    "true",
  );
  await expect(page.locator(".otk-right-panel")).not.toBeVisible();
  const owners = new Set<string>();
  for (const width of [600, 800, 1280, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    await frames(page);
    const settings = await composerSettings(page);
    owners.add(settings.mode === "full" ? "inline" : "folded");
    const [agent] = settings.pickers;
    await page.mouse.move(1, 1);
    await promptBox(page).focus();
    for (const mode of ["normal", "focus", "hover"]) {
      if (mode === "focus") await agent.focus();
      if (mode === "hover") {
        await promptBox(page).focus();
        await agent.hover();
      }
      await frames(page);
      if (mode === "focus") await expect(agent).toBeFocused();
      else await expect(agent).not.toBeFocused();
      expect(await agent.evaluate((el) => el.matches(":hover")))
        .toBe(mode === "hover");
      for (const picker of settings.pickers) {
        await expect(picker).toBeVisible();
        const icon = picker.locator(".otk-control-accessory svg");
        await expect(icon).toBeVisible();
        const value = await icon.evaluate((el) => {
          const control = el.closest("button")!, s = getComputedStyle(control);
          const r = control.getBoundingClientRect();
          const i = el.getBoundingClientRect();
          return {
            icon: [i.width, i.height],
            gaps: [
              i.top - r.top - parseFloat(s.borderTopWidth),
              r.bottom - i.bottom - parseFloat(s.borderBottomWidth),
              r.right - i.right - parseFloat(s.borderRightWidth),
            ],
          };
        });
        const label = await picker.getAttribute("aria-label");
        const description = `${theme.id}/${width}/${mode}: ${label}`;
        expect(value.icon, description).toEqual([16, 16]);
        expect(Math.max(...value.gaps) - Math.min(...value.gaps), description)
          .toBeLessThanOrEqual(1);
      }
    }
    await shot(`composer-accessories-${theme.id}-${width}`);
    await settings.close();
  }
  expect([...owners].sort()).toEqual(["folded", "inline"]);
  await page.setViewportSize({ width: 1280, height: 657 });
  await page.locator(".otk-corner-left").click();
  await page.locator(".otk-corner-right").click();
  await expect(page.locator(".otk-right-panel")).toBeVisible();
}
export async function loadedImage(
  { state, page, nativePage, theme, image, shot }: {
    state: TestState;
    page: Page;
    nativePage(id: string): Promise<void>;
    theme: Theme;
    image: string;
    shot: Inputs["shot"];
  },
) {
  const filename = `sample-${theme.id}.png`;
  const seeded = await state.native<{ id: string }>("/session", "POST", {
    title: `Loaded native image ${theme.id}`,
    messages: [{
      parts: [{ type: "text", text: "Describe these shapes." }, {
        type: "file",
        filename,
        mime: "image/png",
        url: image,
      }],
    }],
  });
  await nativePage(seeded.id);
  const trigger = page.getByRole("button", {
    name: `Open image: ${filename}`,
    exact: true,
  });
  await expect.poll(() =>
    trigger.locator("img").evaluate((el) =>
      (el as HTMLImageElement).naturalWidth
    )
  ).toBe(640);
  expect(await trigger.locator("img").getAttribute("src")).toBe(image);
  await trigger.click();
  const view = page.locator("dialog[open] img");
  await expect.poll(() =>
    view.evaluate((el) => (el as HTMLImageElement).naturalWidth)
  ).toBe(640);
  expect(await view.getAttribute("src")).toBe(image);
  expect(
    await view.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return Math.abs(r.width / r.height - 1.6);
    }),
  ).toBeLessThan(.01);
  expect((await view.boundingBox())!.width).toBeGreaterThan(
    (await trigger.locator("img").boundingBox())!.width,
  );
  await expect(page.locator("dialog[open] h2")).toHaveCount(1);
  await expect(page.locator("dialog[open] h2")).toHaveText(filename);
  await shot(`composer-image-dialog-${theme.id}-1280`);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
}
async function token(page: Page, name: string) {
  return await page.evaluate((name) => {
    const el = document.createElement("span");
    el.style.position = "fixed";
    el.style.visibility = "hidden";
    el.style.color = `var(${name})`;
    document.body.append(el);
    const value = getComputedStyle(el).color;
    el.remove();
    return value;
  }, name);
}
async function nativeInput(page: Page) {
  await frames(page);
  const [caretTop, caretBottom] = await promptBox(page).evaluate(caretGeometry);
  const geometry = await promptBox(page).evaluate((el) => {
    const t = el,
      s = getComputedStyle(t),
      r = t.getBoundingClientRect(),
      footer = document.querySelector(".otk-prompt-actions")!
        .getBoundingClientRect(),
      composer = document.querySelector(".otk-composer")!
        .getBoundingClientRect();
    const result = {
      height: t.clientHeight,
      scrollHeight: t.scrollHeight,
      scrollTop: t.scrollTop,
      line: s.lineHeight,
      resize: s.resize,
      bottom: composer.bottom,
      top: composer.top,
      dockTop:
        document.querySelector(".otk-composer-dock")!.getBoundingClientRect()
          .top,
      footer: [footer.top, footer.bottom],
      inputBottom: r.bottom,
      viewport: innerHeight,
      transcriptBottom:
        document.querySelector(".otk-messages")!.getBoundingClientRect().bottom,
      scroll: [
        document.querySelector(".otk-composer")!.scrollTop,
        document.scrollingElement!.scrollTop,
      ],
    };
    return result;
  });
  return { ...geometry, caretTop, caretBottom };
}
type ComposerSettings = Awaited<ReturnType<typeof composerSettings>>;
const settingOrder = ["Auto-approve", "Agent", "Model", "Variant"];
const toolLabels = { attach: "Attach files", terminal: "Open terminal" };

async function footer(settings: ComposerSettings) {
  const { frame, toolbar, group, mode } = settings;
  const folded = mode !== "full";
  const controls = toolbar.locator(`${liveButtons}:not([popover] *)`);
  const names = (els: Element[]) =>
    els.map((el) => el.getAttribute("aria-label")?.split(":")[0]);
  // 2.194 / S14: the named tracks own footer order, not the order of
  // Prompt's input list. Compare that contract with live DOM and geometry.
  const slots = await toolbar.evaluate((el) => {
    const fitted = el.querySelector(":scope > .otk-prompt-fitted-slots")!;
    const names = (grid: Element) =>
      Array.from(
        getComputedStyle(grid).gridTemplateColumns.matchAll(
          /\[([^\]]+)\]/g,
        ),
        ([, group]) => group.split(/\s+/),
      ).flat();
    const tracks = names(el);
    const start = getComputedStyle(fitted).gridColumnStart;
    const end = getComputedStyle(fitted).gridColumnEnd;
    return {
      tracks,
      fittedTracks: tracks.slice(tracks.indexOf(start), tracks.indexOf(end)),
      split: names(fitted),
      keys: Array.from(
        fitted.querySelectorAll(
          ":scope > .otk-overflow-leading-slot > [data-overflow-key]",
        ),
        (item) => item.getAttribute("data-overflow-key")!,
      ),
      send:
        getComputedStyle(el.querySelector(":scope > .otk-prompt-send-slot")!)
          .gridColumnStart,
    };
  });
  expect([...slots.tracks].sort()).toEqual(["chips", "send", "steer", "tools"]);
  expect([...slots.fittedTracks].sort()).toEqual(["chips", "tools"]);
  expect([...slots.split].sort()).toEqual(["leading", "value"]);
  expect([...slots.keys].sort()).toEqual(Object.keys(toolLabels).sort());
  expect(slots.send).toBe("send");
  const split = {
    leading: mode === "collapsed"
      ? ["More actions"]
      : slots.keys.map((key) => toolLabels[key as keyof typeof toolLabels]),
    value: folded ? ["Next message settings"] : settingOrder,
  };
  const fitted = Object.fromEntries(slots.fittedTracks.map((track, index) => [
    track,
    split[slots.split[index] as keyof typeof split],
  ]));
  expect(await controls.evaluateAll(names)).toEqual(
    slots.tracks.flatMap((track) =>
      track === slots.send ? ["Send"] : fitted[track] ?? []
    ),
  );
  if (mode !== "collapsed") {
    for (const [key, name] of Object.entries(toolLabels)) {
      await expect(
        toolbar.locator(
          `.otk-overflow-leading-slot [data-overflow-key="${key}"]`,
        ).getByRole(
          "button",
          { name, exact: true },
        ),
      ).toBeVisible();
    }
  }
  await expect(
    toolbar.locator(".otk-prompt-send-slot > [data-primary-action]"),
  ).toHaveAttribute("aria-label", "Send");
  const row = await controls.evaluateAll((els) => {
    const toolbar = els[0].closest(".otk-prompt-actions")!;
    const r = toolbar.getBoundingClientRect();
    return {
      controls: els.map((el) => {
        const { y, width, left, right, height } = el.getBoundingClientRect();
        return { y, width, left, right, height };
      }),
      bounds: { left: r.left, right: r.right },
      scroll: toolbar.scrollWidth - toolbar.clientWidth,
    };
  });
  const centres = row.controls.map((b) => b.y + b.height / 2);
  expect(Math.max(...centres) - Math.min(...centres)).toBeLessThanOrEqual(.5);
  expect(row.scroll).toBeLessThanOrEqual(0);
  let previous = row.bounds.left;
  for (const b of row.controls) {
    expect(b.width).toBeGreaterThan(0);
    expect(b.left).toBeGreaterThanOrEqual(previous - .5);
    expect(b.right).toBeLessThanOrEqual(row.bounds.right + .5);
    previous = b.right;
  }
  // Edit prompt moved above the toolbar; prove its corner and Send alignment
  // there rather than making its centre match the footer's centre.
  const pencil = frame.locator(".otk-prompt-corner").getByRole("button", {
    name: "Edit prompt",
    exact: true,
  });
  await expect(pencil).toBeVisible();
  const corner = await pencil.evaluate((el) => {
    const b = el.getBoundingClientRect(), frame = el.closest(".otk-composer")!;
    const f = frame.getBoundingClientRect(), css = getComputedStyle(frame);
    return {
      right: b.right,
      delta: Math.abs(
        b.top - f.top - parseFloat(css.borderTopWidth) -
          (f.right - b.right - parseFloat(css.borderRightWidth)),
      ),
    };
  });
  expect(corner.delta).toBeLessThanOrEqual(1);
  expect(Math.abs(corner.right - row.controls.at(-1)!.right))
    .toBeLessThanOrEqual(.5);

  const settingsButtons = group.locator(
    `:scope > ${liveButtons}, :scope > .otk-popover > ${liveButtons}`,
  );
  expect(await settingsButtons.evaluateAll(names)).toEqual(settingOrder);
  if (folded) {
    const boxes = await settingsButtons.evaluateAll((els) =>
      els.map((el) => {
        const { width, left, right, top, bottom } = el.getBoundingClientRect();
        return { width, left, right, top, bottom };
      })
    );
    const bounds = (await group.boundingBox())!;
    let bottom = bounds.y;
    for (const b of boxes) {
      expect(b.width).toBeGreaterThan(0);
      expect(b.left).toBeGreaterThanOrEqual(bounds.x - .5);
      expect(b.right).toBeLessThanOrEqual(bounds.x + bounds.width + .5);
      expect(b.top).toBeGreaterThanOrEqual(bottom - .5);
      expect(b.bottom).toBeLessThanOrEqual(bounds.y + bounds.height + .5);
      bottom = b.bottom;
    }
  }
}

async function wholeSettings(settings: ComposerSettings) {
  const model = settings.pickers[1];
  for (
    const selector of [".otk-composer-provider", ".otk-composer-model-name"]
  ) {
    const label = model.locator(selector);
    await expect(label).toBeVisible();
    expect(await label.evaluate((el) => el.clientWidth)).toBeGreaterThan(0);
  }
  const live = await settings.group.evaluate((el) => ({
    width: el.getBoundingClientRect().width,
    labels: Array.from(el.querySelectorAll(
      ".otk-picker-label, .otk-control-value-label, .otk-composer-model > span",
    )).filter((label) => label.clientWidth !== 0).map((label) => ({
      name: label.textContent,
      client: label.clientWidth,
      source: label.scrollWidth,
    })),
  }));
  expect(live.labels.length).toBeGreaterThanOrEqual(3);
  for (const label of live.labels) {
    expect(label.source - label.client, label.name ?? "setting label")
      .toBeLessThanOrEqual(.5);
  }
  const fit = await settings.geometry();
  if (settings.mode === "full") {
    expect(Math.abs(fit.face - live.width)).toBeLessThanOrEqual(1);
  } else {
    // The expanded group belongs to the popover; no truncated inline copy.
    await expect(
      settings.toolbar.getByRole("group", {
        name: "Next message settings",
        exact: true,
      }).and(settings.toolbar.locator(".otk-prompt-context:not([popover] *)")),
    )
      .toHaveCount(0);
  }
  return { ...fit, live };
}
export async function collections456(input: Inputs) {
  const { state, page, cdp, themes, native, content, scenes, paint, shot } =
    input;
  const lines = (n: number) =>
    Array.from({ length: n }, (_, i) => `Draft line ${i + 1}`).join("\n");
  const nativePage = async (id: string, reload = false) => {
    const since = input.traffic.sent.length,
      receivedSince = input.traffic.received.length;
    if (reload) await page.reload();
    else await page.goto(native.url + "/#/local/" + id);
    // The legacy sizing scene joins these same viewing receipts. Mounted
    // controls precede their completion; their feedback adds a notice row.
    for (const method of ["layout.location", "sessions.seen"]) {
      await expect.poll(() =>
        input.traffic.sent.slice(since).some(({ frame }) =>
          frame.t === "request" && frame.method === method &&
          frame.params?.sessionID === id &&
          input.traffic.received.slice(receivedSince).some((result) =>
            result.t === "request.result" &&
            result.ref?.key === frame.ref?.key &&
            (result.outcome as { ok?: boolean })?.ok
          )
        ) ||
        method === "layout.location" &&
          input.traffic.received.slice(receivedSince).some((frame) =>
            // A restored location is deliberately not written again. The boot
            // preferences are its authoritative receipt on a same-session reload.
            frame.t === "prefs" && (frame.prefs as {
              shellLayout?: { projectLocations?: { sessionID?: string }[] };
            }).shellLayout?.projectLocations?.some((location) =>
              location.sessionID === id
            )
          )
      ).toBe(true);
    }
    await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
    await frames(page);
  };
  await test.step("4/native-composer", async () => {
    const restored = await state.native<{ id: string }>("/session", "POST", {
      title: "Restored native composer choice",
      messages: [{
        agent: "reviewer",
        model: { providerID: "fake2", modelID: "scripted" },
        variant: "high",
        parts: [{ type: "text", text: "Restored visual choice" }],
      }],
    });
    await page.setViewportSize({ width: 1280, height: 657 });
    await nativePage(native.emptyID);
    const prompt = promptBox(page);
    await expect(page.locator(".otk-variant-picker > button")).toHaveAttribute(
      "aria-label",
      "Variant: High, agent default",
    );
    for (const theme of themes) {
      await test.step(theme.id, async () => {
        // Reload preserves draft choices. Give each theme a fresh session so
        // its configured defaults cannot inherit the previous theme's edits.
        const composer = await state.native<{ id: string }>(
          "/session",
          "POST",
          { title: `Composer theme ${theme.id}` },
        );
        await nativePage(composer.id);
        // Every theme starts in the same full-label lane. Responsive pressure
        // later in this iteration must not leak into the next theme's baseline.
        await state.product("layout.patch", {
          leftCollapsed: false,
          rightCollapsed: false,
          rightView: "sessions",
          leftWidth: 248,
          rightWidth: 320,
        });
        await expect.poll(async () =>
          (await page.locator(".otk-project-inbox").boundingBox())!.width
        ).toBe(248);
        await paint(theme);
        await expect(page.locator(".otk-variant-picker > button"))
          .toHaveAttribute("aria-label", "Variant: High, agent default");
        await prompt.fill("");
        await prompt.focus();
        await composerAccessories(page, theme, shot);
        await prompt.focus();
        await expect(prompt).toHaveCSS("outline-style", "none");
        await expect(page.locator(".otk-composer")).toHaveCSS(
          "border-color",
          await token(page, "--otk-action-focus"),
        );
        expect((await nativeInput(page)).height).toBe(48);
        await expectPrimaryBlocked(
          send(page),
          "Write a message",
        );
        const emptySettings = await composerSettings(page);
        await footer(emptySettings);
        await emptySettings.close();
        await shot(`composer-empty-${theme.id}-1280`);

        // 2.175 centers the fresh-session composer as it grows. Exercise the
        // unchanged fixed-bottom resize contract in a docked conversation.
        await nativePage(restored.id);
        await expect(page.getByText("Restored visual choice", { exact: true }))
          .toBeVisible();
        await prompt.fill("");
        await prompt.focus();
        const empty = await nativeInput(page);
        expect(empty.height).toBe(48);
        for (let n = 1; n <= 14; n++) {
          if (n > 1) await page.keyboard.press("Shift+Enter");
          await page.keyboard.insertText(`Draft line ${n}`);
          await expectPrompt(prompt, lines(n));
          const g = await nativeInput(page);
          expect(g.height).toBe(Math.min(240, Math.max(48, n * 24)));
          expect([g.line, g.resize]).toEqual(["24px", "none"]);
          expect(g.bottom).toBe(empty.bottom);
          expect(g.footer).toEqual(empty.footer);
          expect(g.top).toBe(empty.top - g.height + empty.height);
          // WP1's runtime status slot belongs to the dock, above the input.
          expect(Math.abs(g.transcriptBottom - g.dockTop)).toBeLessThanOrEqual(
            .5,
          );
          expect(g.footer[0]).toBeGreaterThanOrEqual(g.inputBottom);
          expect(g.footer[1]).toBeLessThan(g.viewport);
          expect(g.scroll).toEqual([0, 0]);
          expect(g.caretTop).toBeGreaterThanOrEqual(0);
          expect(g.caretBottom).toBeLessThanOrEqual(g.height);
          if (n > 10) {
            expect(g.scrollHeight).toBeGreaterThan(g.height);
            expect(g.scrollTop).toBeGreaterThan(0);
          }
          if ([1, 4, 14].includes(n)) {
            await shot(`composer-${n}-${theme.id}-1280`);
          }
        }
        await prompt.fill("");
        expect((await nativeInput(page)).height).toBe(48);
        await prompt.fill(
          "The composer follows the draft as its words wrap across the available lane. "
            .repeat(4),
        );
        const wide = await nativeInput(page);
        await page.setViewportSize({ width: 1060, height: 657 });
        const narrow = await nativeInput(page);
        expect(narrow.height).toBeGreaterThan(wide.height);
        expect(narrow.height).toBeLessThanOrEqual(240);
        await page.setViewportSize({ width: 1280, height: 657 });
        expect((await nativeInput(page)).height).toBe(wide.height);
        await page.getByRole("button", { name: "Edit prompt", exact: true })
          .click();
        await page.locator("textarea[name=editor]").fill(lines(4));
        await shot(`composer-editor-${theme.id}-1280`);
        await page.locator(".otk-editor footer button:last-child").click();
        await expectPrompt(prompt, lines(4));
        expect((await nativeInput(page)).height).toBe(96);
        await prompt.fill("");
        await nativePage(composer.id);
        await prompt.fill("Measure all available footer controls");
        const model = page.locator(".otk-model-picker > button"),
          variant = page.locator(".otk-variant-picker > button");
        const applied = await token(page, "--applied-fg");
        await expect(variant).toHaveCSS("color", applied);
        await expect(model).toHaveClass(/is-applied/);
        const modelGeometry = await model.evaluate((el) => {
          const p = el.querySelector(".otk-composer-provider")!
              .getBoundingClientRect(),
            m = el.querySelector(".otk-composer-model-name")!
              .getBoundingClientRect();
          return {
            gap: m.left - p.right,
            centre: Math.abs(p.y + p.height / 2 - m.y - m.height / 2),
          };
        });
        expect(modelGeometry.gap).toBe(8);
        expect(modelGeometry.centre).toBeLessThanOrEqual(.5);
        await expect(page.locator(".otk-composer-provider:not([inert] *)"))
          .toHaveCSS(
            "color",
            applied,
          );
        await expect(page.locator(".otk-composer-model-name:not([inert] *)"))
          .toHaveCSS(
            "color",
            applied,
          );
        const appliedBox = await variant.boundingBox();
        await variant.click();
        await page.locator(
          ".otk-variant-picker [data-picker-key=high] .otk-picker-option",
        ).click();
        await expect(variant).toHaveAttribute("aria-label", "Variant: High");
        await expect(variant).not.toHaveClass(/is-applied/);
        expect(await variant.boundingBox()).toEqual(appliedBox);
        expect(await variant.evaluate((el) => getComputedStyle(el).color)).not
          .toBe(applied);
        const explicit = await variant.evaluate((el) => ({
          text: el.textContent,
          font: getComputedStyle(el).font,
        }));
        await variant.click();
        await page.locator(
          '.otk-variant-picker [data-picker-key=""] .otk-picker-option',
        ).click();
        await expect(variant).toHaveAttribute(
          "aria-label",
          "Variant: High, agent default",
        );
        await expect(variant).toHaveCSS("color", applied);
        expect(await variant.boundingBox()).toEqual(appliedBox);
        expect(
          await variant.evaluate((el) => ({
            text: el.textContent,
            font: getComputedStyle(el).font,
          })),
        ).toEqual(explicit);
        await variant.click();
        await expect(page.locator('.otk-variant-picker [data-picker-key=""]'))
          .toHaveAttribute("aria-selected", "true");
        await expect(
          page.locator('.otk-variant-picker [data-picker-key=""] small'),
        ).toHaveText("High");
        await expect(page.locator(".otk-variant-picker [data-picker-key=high]"))
          .toHaveAttribute("aria-selected", "false");
        const pointer = await selectionGeometry({
          send: (method, params = {}) =>
            cdp.send(method as Parameters<CDPSession["send"]>[0], params),
        }, '.otk-variant-picker [data-picker-key=""]');
        expect(pointer).toHaveLength(1);
        expect([pointer[0].w, pointer[0].h, pointer[0].selected]).toEqual([
          3,
          14,
          true,
        ]);
        expect(pointer[0].centred).toBeLessThanOrEqual(.5);
        await page.keyboard.press("Escape");
        await variant.click();
        await page.locator(
          ".otk-variant-picker [data-picker-key=high] .otk-picker-option",
        ).click();
        await model.click();
        await page.locator(".otk-model-picker input[type=search]").fill(
          "Scripted with variants",
        );
        await page.locator(
          '.otk-model-picker [data-picker-key=\'["fake2","scripted"]\'] .otk-picker-option',
        ).click();
        await expect(model).not.toHaveClass(/is-applied/);
        await expect(page.locator(".otk-composer-provider:not([inert] *)"))
          .toHaveCSS(
            "color",
            applied,
          );
        expect(
          await page.locator(".otk-composer-model-name:not([inert] *)")
            .evaluate((el) =>
              getComputedStyle(el).color ===
                getComputedStyle(el.closest("button")!).color
            ),
        ).toBe(true);
        const chosenSettings = await composerSettings(page);
        await footer(chosenSettings);
        await chosenSettings.close();
        await shot(`composer-chosen-${theme.id}-1280`);
        await page.locator(".otk-agent-picker > button").click();
        await page.locator(
          ".otk-agent-picker [data-picker-key=reviewer] .otk-picker-option",
        ).click();
        await expect(page.locator(".otk-composer-agent:not([inert] *)"))
          .toHaveCSS(
            "color",
            "rgb(18, 171, 239)",
          );
        const reviewerSettings = await composerSettings(page);
        // 2.194 publishes the source of explicit agent and model choices.
        const labels = [
          "Agent: Reviewer (Draft choice)",
          "Model: Second fixture provider Scripted with variants (Draft choice)",
          "Variant: High",
        ];
        for (const [i, picker] of reviewerSettings.pickers.entries()) {
          await expect(picker).toHaveAttribute("aria-label", labels[i]);
          const delta = await picker.evaluate((el) => {
            const a = el.querySelector(".otk-control-value-label")!
                .getBoundingClientRect(),
              b = el.querySelector(".otk-control-accessory svg")!
                .getBoundingClientRect();
            return Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
          });
          expect(delta).toBeLessThanOrEqual(.5);
        }
        await wholeSettings(reviewerSettings);
        await reviewerSettings.close();
        for (
          const [kind, key] of [["agent", "reviewer"], [
            "model",
            JSON.stringify(["fake2", "scripted"]),
          ], ["variant", "high"]]
        ) {
          const before = await prompt.boundingBox(),
            trigger = page.locator(`.otk-${kind}-picker > button`);
          await trigger.click();
          const panel = page.locator(`.otk-${kind}-picker .otk-surface`);
          await expect(panel).toBeVisible();
          await frames(page);
          expect(await prompt.boundingBox()).toEqual(before);
          const a = (await trigger.boundingBox())!,
            b = (await panel.boundingBox())!;
          expect(b.y + b.height).toBeLessThanOrEqual(a.y + .5);
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.width).toBeLessThanOrEqual(1280);
          expect(
            Math.abs(
              a.x + b.width <= 1280 ? b.x - a.x : b.x + b.width - a.x - a.width,
            ),
          ).toBeLessThanOrEqual(.5);
          const selector = `.otk-${kind}-picker [data-picker-key=${
            JSON.stringify(key)
          }]`;
          const pointers = await selectionGeometry({
            send: (method, params = {}) =>
              cdp.send(method as Parameters<CDPSession["send"]>[0], params),
          }, selector);
          expect(pointers).toHaveLength(1);
          expect([
            pointers[0].selected,
            pointers[0].ariaSelected,
            pointers[0].w,
            pointers[0].h,
            pointers[0].start,
            pointers[0].shift,
          ]).toEqual([true, "true", 3, 14, 3, 0]);
          expect(pointers[0].centred).toBeLessThanOrEqual(.5);
          expect(
            await page.locator(selector).evaluate((el) => {
              const r = el.getBoundingClientRect(),
                list = el.closest(".otk-picker-groups")!
                  .getBoundingClientRect();
              return r.top >= list.top - .5 && r.bottom <= list.bottom + .5 &&
                r.top >= 0 && r.bottom <= innerHeight;
            }),
          ).toBe(true);
          if (kind === "model") {
            expect(
              await page.locator(".otk-model-picker [role=group]").evaluateAll((
                sections,
              ) =>
                sections.filter((section) =>
                  !["Favourites", "Recent"].includes(
                    section.getAttribute("aria-label") ?? "",
                  )
                )
                  .flatMap((section) =>
                    Array.from(
                      section.querySelectorAll(".otk-picker-name small"),
                    )
                  ).length
              ),
            ).toBe(0);
            const row = page.locator(selector),
              action = row.locator(".otk-picker-action");
            const geometry = await row.evaluate((el) => {
              const action = el.querySelector(".otk-picker-action")!,
                a = action.getBoundingClientRect(),
                r = el.getBoundingClientRect();
              return {
                inside: a.left >= r.left && a.right <= r.right &&
                  a.top >= r.top && a.bottom <= r.bottom,
                shared: action.closest("[data-otk-selection]") === el,
                centre: Math.abs(a.y + a.height / 2 - r.y - r.height / 2),
                icon:
                  action.querySelector("svg")!.getBoundingClientRect().width,
                common: document.querySelector(
                  ".otk-prompt-actions [data-primary-action] svg",
                )!
                  .getBoundingClientRect().width,
              };
            });
            expect(geometry.inside && geometry.shared).toBe(true);
            expect(geometry.centre).toBeLessThanOrEqual(.5);
            expect(geometry.icon).toBe(geometry.common);
            const persistedFavourite = (since: number, saved: boolean) =>
              expect.poll(() =>
                input.traffic.received.slice(since).some((frame) =>
                  frame.t === "prefs" &&
                  (frame.prefs as Preferences)["models.favourite"].some(
                      (model) =>
                        model.provider === "fake2" &&
                        model.model === "scripted",
                    ) === saved
                )
              ).toBe(true);
            let since = input.traffic.received.length;
            await action.click();
            await persistedFavourite(since, true);
            // The preference publication can replace the picker projection.
            // Capture and remove the saved favourite from the current picker.
            const openModel = async () => {
              if (await trigger.getAttribute("aria-expanded") === "false") {
                await trigger.click();
              }
              await expect(panel).toBeVisible();
            };
            await openModel();
            // The selected option stays pinned after the regrouping, but
            // its heading only renders in the scroll window. Reveal the top.
            const list = panel.getByRole("listbox", { name: "Choose model" });
            await list.hover();
            await page.mouse.wheel(0, -10_000);
            await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(
              0,
            );
            await expect(panel.locator("h3").first())
              .toHaveText("Favourites");
            await expect(
              panel.getByRole("group", { name: "Favourites" })
                .locator(".otk-picker-name small"),
            ).toHaveText(
              "Second fixture provider",
            );
            const favouritePointer = await selectionGeometry({
              send: (method, params = {}) =>
                cdp.send(method as Parameters<CDPSession["send"]>[0], params),
            }, selector);
            expect(favouritePointer).toHaveLength(1);
            expect([
              favouritePointer[0].selected,
              favouritePointer[0].w,
              favouritePointer[0].h,
            ]).toEqual([true, 3, 14]);
            expect(favouritePointer[0].centred).toBeLessThanOrEqual(.5);
            expect(
              await action.evaluate((el) => {
                const a = el.getBoundingClientRect(),
                  r = el.closest("[data-picker-key]")!.getBoundingClientRect();
                return a.left >= r.left && a.right <= r.right &&
                  a.top >= r.top && a.bottom <= r.bottom &&
                  Math.abs(a.y + a.height / 2 - r.y - r.height / 2) <= .5;
              }),
            ).toBe(true);
            expect(
              await action.locator("svg").evaluate((el) =>
                el.getBoundingClientRect().width
              ),
            ).toBe(geometry.common);
            await shot(`composer-favourite-${theme.id}-1280`);
            await openModel();
            since = input.traffic.received.length;
            await row.getByRole("button", {
              name: "Remove Scripted with variants from favourites",
              exact: true,
            }).click();
            await persistedFavourite(since, false);
            await openModel();
          }
          await shot(`composer-picker-${kind}-${theme.id}-1280`);
          await page.keyboard.press("Escape");
        }
        // Own the lane at the point of measurement, after earlier scenes have
        // finished their layout writes, and observe the browser's acceptance.
        await state.product("layout.patch", {
          leftWidth: 300,
          rightWidth: 320,
        });
        await expect.poll(async () =>
          (await page.locator(".otk-project-inbox").boundingBox())!.width
        ).toBe(300);
        for (const width of [1180, 1060]) {
          await page.setViewportSize({ width, height: 657 });
          await frames(page);
          const settings = await composerSettings(page);
          const g = await wholeSettings(settings);
          await test.info().attach(
            `composer-responsive-geometry-${theme.id}-${width}`,
            {
              body: JSON.stringify(
                await settings.pickers[1].locator(".otk-composer-model-name")
                  .evaluate((
                    el,
                    fit,
                  ) => ({
                    name: el.textContent,
                    client: el.clientWidth,
                    source: el.scrollWidth,
                    model: el.closest("button")!.getBoundingClientRect().width,
                    lane: document.querySelector(".otk-composer")!
                      .getBoundingClientRect().width,
                    panels: [".otk-project-inbox", ".otk-right-panel"].map((
                      selector,
                    ) =>
                      document.querySelector(selector)!.getBoundingClientRect()
                        .width
                    ),
                    fit,
                  }), g),
              ),
              contentType: "application/json",
            },
          );
          await footer(settings);
          await shot(`composer-responsive-${theme.id}-${width}`);
          await settings.close();
        }
        for (const width of [1280, 1060]) {
          await page.setViewportSize({ width, height: 657 });
          await frames(page);
          const settings = await composerSettings(page);
          const positions = () =>
            Promise.all(
              settings.pickers.map((picker) =>
                picker.evaluate((el) => {
                  const r = el.getBoundingClientRect();
                  return [r.left, r.top, r.width, r.height];
                })
              ),
            );
          const before = await positions();
          for (const on of [false, true, false]) {
            const toggle = settings.group.getByRole("button", {
              name: "Auto-approve",
              exact: true,
            });
            await expect(toggle).toBeVisible();
            if (await toggle.getAttribute("aria-pressed") !== String(on)) {
              await toggle.click();
              await page.getByRole("menuitem", {
                name: on ? "Auto-accept" : "Always ask",
                exact: true,
              }).click();
            }
            // A pointer click on the prompt would light-dismiss folded settings.
            await page.mouse.move(1, 1);
            await prompt.focus();
            await expect(toggle).toHaveAttribute("aria-pressed", String(on));
            await expect(toggle).toHaveAttribute("aria-label", "Auto-approve");
            expect(
              await toggle.evaluate((el) => el.classList.contains("is-on")),
            ).toBe(on);
            expect((await toggle.boundingBox())!.width).toBe(28);
            expect((await toggle.boundingBox())!.height).toBe(28);
            await expect(toggle).toHaveCSS(
              "color",
              await token(page, on ? "--otk-action-text" : "--otk-fg-3"),
            );
            expect(
              await toggle.evaluate((el) =>
                el.classList.contains("is-selected") ||
                el.classList.contains("otk-selection-item") ||
                el.hasAttribute("data-otk-selection") ||
                ["::before", "::after"].some((p) =>
                  !["none", "normal"].includes(getComputedStyle(el, p).content)
                )
              ),
            ).toBe(false);
            await footer(settings);
            expect(await positions()).toEqual(before);
            await shot(`composer-auto-${on}-${theme.id}-${width}`);
          }
          await settings.close();
        }
        await page.setViewportSize({ width: 1280, height: 657 });
        const image = await page.evaluate(() => {
          const canvas = document.createElement("canvas");
          canvas.width = 640;
          canvas.height = 400;
          const ctx = canvas.getContext("2d")!;
          ctx.fillStyle = "#234651";
          ctx.fillRect(0, 0, 640, 400);
          ctx.fillStyle = "#7fc8b8";
          ctx.fillRect(40, 40, 240, 240);
          ctx.fillStyle = "#f2c16d";
          ctx.beginPath();
          ctx.arc(440, 160, 100, 0, Math.PI * 2);
          ctx.fill();
          return canvas.toDataURL("image/png");
        });
        await page.evaluate((image) => {
          const data = new DataTransfer();
          data.items.add(
            new File(
              [Uint8Array.from(
                atob(image.split(",")[1]),
                (c) => c.charCodeAt(0),
              )],
              "sample.png",
              { type: "image/png" },
            ),
          );
          document.querySelector(".otk-prompt-input")!.dispatchEvent(
            new ClipboardEvent("paste", { bubbles: true, clipboardData: data }),
          );
        }, image);
        await expect(page.locator(".otk-prompt-pill")).toHaveCount(1);
        await expect.poll(() =>
          page.locator(".otk-prompt-pill img").evaluate((el) =>
            (el as HTMLImageElement).naturalWidth
          )
        ).toBe(640);
        expect(await page.locator(".otk-prompt-pill img").getAttribute("src"))
          .toBe(image);
        expect(
          await page.locator(".otk-prompt-pill").evaluate((el) => {
            const a = el.querySelector("img")!.getBoundingClientRect(),
              b = el.querySelector("button:last-child")!
                .getBoundingClientRect();
            return Math.abs(a.y + a.height / 2 - b.y - b.height / 2);
          }),
        ).toBeLessThanOrEqual(.5);
        await shot(`composer-image-${theme.id}-1280`);
        await page.locator(".otk-prompt-pill button:last-child").click();
        await loadedImage({
          state,
          page,
          nativePage,
          theme,
          image,
          shot,
        });
        await nativePage(composer.id);
        await prompt.fill("");
        await prompt.press("!");
        await page.keyboard.insertText("printf shell-source");
        await expect(prompt).toHaveAccessibleName("Shell");
        await shot(`composer-shell-${theme.id}-1280`);
        await prompt.press("Escape");
        await expect(prompt).toHaveAccessibleName("Prompt");
        await prompt.fill("");
        // A same-tab reload keeps the explicitly selected variant, even
        // when its value is identical to the agent default.
        await nativePage(composer.id, true);
        const reloaded = await composerSettings(page);
        await expect(reloaded.pickers[2]).toHaveAttribute(
          "aria-label",
          "Variant: High",
        );
        await expect(reloaded.pickers[2]).not.toHaveClass(/is-applied/);
        await expect(reloaded.pickers[0])
          .toHaveAttribute("aria-label", "Agent: Reviewer (Draft choice)");
        await reloaded.close();
        for (
          const [agent, label, choice] of [["plan", "Plan", "Low"], [
            "build",
            "Build",
            "High",
          ]]
        ) {
          const before = await composerSettings(page);
          await before.pickers[0].click();
          await before.group.locator(
            `.otk-agent-picker [data-picker-key=${agent}] .otk-picker-option`,
          ).click();
          const after = await composerSettings(page);
          await expect(after.pickers[0].locator(".otk-composer-agent"))
            .toHaveText(label);
          await expect(after.pickers[2]).toHaveAttribute(
            "aria-label",
            new RegExp(`^Variant: ${choice}(?:,|$)`),
          );
          await shot(`composer-${agent}-${theme.id}-1280`);
          await after.close();
        }
        await nativePage(restored.id);
        const restoredSettings = await composerSettings(page);
        for (const picker of restoredSettings.pickers) {
          await expect(picker).not.toHaveClass(/is-applied/);
        }
        await expect(restoredSettings.pickers[2])
          .toHaveAttribute("aria-label", "Variant: High");
        const restoredModel = restoredSettings.pickers[1];
        await expect(restoredModel.locator(".otk-composer-provider"))
          .toHaveText(
            "Second fixture provider",
          );
        await expect(restoredModel.locator(".otk-composer-model-name"))
          .toHaveText(
            "Scripted with variants",
          );
        await expect(restoredModel.locator(".otk-composer-provider"))
          .toHaveCSS(
            "color",
            applied,
          );
        expect(
          await restoredModel.evaluate((el) => {
            const provider = el.querySelector(".otk-composer-provider")!,
              name = el.querySelector(".otk-composer-model-name")!,
              a = provider.getBoundingClientRect(),
              b = name.getBoundingClientRect();
            return b.left - a.right === 8 &&
              Math.abs(a.y + a.height / 2 - b.y - b.height / 2) <= .5 &&
              getComputedStyle(name).color === getComputedStyle(el).color;
          }),
        ).toBe(true);
        await shot(`composer-restored-${theme.id}-1280`);
        await restoredSettings.close();
      });
    }
  });
  const select = async (name: string) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    // D74: Work is scoped to its reply. Opening it in the conversation being
    // left cannot prepare a renderer scene. The reading scene opens its own.
    await state.product("prefs.set", { key: "expandDelegation", value: true });
    // Each fixed source owns its disclosure input. The files scene expands
    // changes; later scenes retain the legacy default instead of inheriting it.
    await state.product("prefs.set", {
      key: "collapseFileChanges",
      value: name !== "files",
    });
    await fixedContent(state, page, content.sessionID, name);
  };
  await test.step("5/public-takeovers", async () => {
    for (
      const scene of [
        "permission",
        "permission-read",
        "permission-edit",
        "question",
      ]
    ) {
      const kind = scene === "question" ? "question" : "permission";
      await select(scene);
      const dock = page.locator(`.otk-${kind}-dock`);
      await expect(dock).toBeVisible();
      for (const theme of themes) {
        await paint(theme);
        await expect(page.locator(".otk-composer")).toHaveAttribute(
          "data-takeover",
          "true",
        );
        await expect(dock.locator(".otk-surface")).toHaveCSS(
          "border-top-width",
          "1px",
        );
        await expect(page.locator(".otk-prompt")).toBeHidden();
        if (kind === "permission") {
          await expect(dock.locator(".otk-permission-summary")).toContainText(
            scene === "permission" ? "echo proof" : "README.md",
          );
        } else {
          const panel = dock.locator(".otk-tabs-panel[data-active=true]");
          await expect(dock.getByRole("tab")).toHaveCount(3);
          const items = await selectionGeometry(
            {
              send: (method, params = {}) =>
                cdp.send(method as Parameters<CDPSession["send"]>[0], params),
            },
            ".otk-question-dock .otk-tabs-steps [role=tab]",
          );
          expect(items).toHaveLength(3);
          for (const item of items) {
            expect(item.shift).toBe(0);
            expect(item.orientation).toBe("horizontal");
            expect(item.h).toBe(2);
          }
          const choices = panel.locator(".otk-choice-frame");
          expect(await choices.count()).toBeGreaterThanOrEqual(2);
          await expect(choices.locator(".otk-choice-mark")).toHaveCount(
            await choices.count(),
          );
          await panel.locator("textarea").fill("My own output");
          // V3's approved native field owns its focus paint, not the option row.
          await expect(panel.locator("textarea")).toHaveCSS(
            "outline-style",
            "solid",
          );
          await expect(panel.locator("[data-question-row]:has(textarea)"))
            .toHaveCSS(
              "outline-style",
              "none",
            );
          await expect(panel.locator("[data-question-row]:has(textarea)"))
            .toHaveCSS("box-shadow", /inset/);
          expect(
            await panel.locator("textarea").evaluate(
              (el) => {
                const r = el.getBoundingClientRect(),
                  clip = el.closest(".otk-tabs-panels")!
                    .getBoundingClientRect(),
                  s = getComputedStyle(el),
                  out = Math.max(
                    0,
                    parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset),
                  );
                return r.left - out >= clip.left &&
                  r.right + out <= clip.right && r.top - out >= clip.top &&
                  r.bottom + out <= clip.bottom;
              },
            ),
          ).toBe(true);
          await panel.locator("textarea").press("Enter");
          const primary = dock.locator(".otk-question-actions .otk-primary");
          await expect(primary).toBeFocused();
          await expect(primary).toHaveCSS("outline-style", "solid");
          const ratio = await primary.evaluate((el) => {
            const s = getComputedStyle(el),
              lum = (rgb: string) =>
                rgb.match(/[\d.]+/g)!.slice(0, 3).map((p) => Number(p) / 255)
                  .map((c) =>
                    c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4
                  ).reduce(
                    (sum, c, i) => sum + c * [.2126, .7152, .0722][i],
                    0,
                  ),
              a = lum(s.outlineColor),
              b = lum(s.backgroundColor);
            return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
          });
          expect(ratio).toBeGreaterThanOrEqual(3);
          expect(
            await page.evaluate(() => {
              const prior = document.activeElement as HTMLElement;
              const styles = [
                '<div tabindex="-1"></div>',
                '<div tabindex="0"></div>',
                '<div role="region" tabindex="0"></div>',
                '<div role="tabpanel" tabindex="0"></div>',
                '<section tabindex="0"></section>',
              ].map((html) => {
                const host = document.createElement("div");
                host.innerHTML = html;
                const el = host.firstElementChild as HTMLElement;
                document.body.append(el);
                el.focus();
                const outline = getComputedStyle(el).outlineStyle;
                el.remove();
                return outline;
              });
              prior.focus();
              return styles;
            }),
          ).toEqual(["none", "none", "none", "none", "none"]);
          await shot(`takeover-own-answer-${theme.id}-1280`);
          await dock.getByRole("tab", { name: /Details/ }).click();
          await dock.locator(".otk-tabs-panel[data-active=true] button").first()
            .click();
          await shot(`takeover-multiple-${theme.id}-1280`);
          await dock.getByRole("tab").last().click();
          await shot(`takeover-review-${theme.id}-1280`);
          await dock.getByRole("tab").first().click();
        }
        await shot(`takeover-${scene}-${theme.id}-1280`);
      }
      if (kind === "permission") {
        await dock.locator(".otk-permission-actions button").first().click();
      } else {
        await dock.getByRole("tab").last().click();
        await dock.getByRole("button", { name: "Send answers", exact: true })
          .click();
      }
      await expect(page.locator(".otk-takeover-notice .is-pending"))
        .toBeVisible();
      for (const theme of themes) {
        await paint(theme);
        await expect(page.locator(".otk-takeover-notice [role=status]"))
          .toHaveCount(1);
        await expect(dock.locator(".otk-field-feedback")).toHaveCount(0);
        const icon = await page.locator(
          ".otk-takeover-notice .otk-composer-notice-icon",
        ).evaluate((el) => {
          const a = el.getBoundingClientRect(),
            svg = el.querySelector("svg")!.getBoundingClientRect();
          return {
            size: [svg.width, svg.height],
            text: el.textContent,
            gaps: [
              svg.left - a.left,
              a.right - svg.right,
              svg.top - a.top,
              a.bottom - svg.bottom,
            ],
          };
        });
        expect(icon.size).toEqual([16, 16]);
        expect(icon.text).toBe("");
        expect(Math.max(...icon.gaps) - Math.min(...icon.gaps))
          .toBeLessThanOrEqual(1);
        // The joined notice owns pending status; the footer keeps only the
        // persistent mutation primary, disabled with its reason. Presentation-
        // only local dismissal remains available, as in the transport contract.
        await expect(
          dock.locator(
            ".otk-surface-actions button:visible:not([data-request-dismiss])",
          ),
        )
          .toHaveCount(1);
        await expect(
          dock.locator(".otk-surface-actions [data-request-dismiss]"),
        )
          .toHaveCount(1);
        await expect(
          dock.getByRole("button", { name: "Dismiss locally", exact: true }),
        )
          .toBeEnabled();
        await expectPrimaryBlocked(
          dock.locator(".otk-surface-actions [data-primary-action]"),
          kind === "question" ? "Sending answer" : "Sending response",
        );
        await shot(`takeover-pending-${kind}-${theme.id}-1280`);
      }
      await state.controller.call("scenario", {
        lease: state.lease.lease,
        action: "fail",
      });
      // D87 keeps settled failures in Notifications. The operation diagnostics
      // owner now publishes a safe server reason, not the private cause.
      const failureName = kind === "question"
        ? /^Sending answer failed:/
        : /^Sending response failed:/;
      const failure = page.getByRole("region", { name: "Notifications" })
        .locator(".otk-toast")
        .filter({ has: page.getByRole("alert", { name: failureName }) });
      const alert = failure.getByRole("alert", { name: failureName });
      await expect(alert).toHaveCount(1);
      await expect(dock.locator("[role=alert]")).toHaveCount(0);
      for (const theme of themes) {
        await paint(theme);
        await expect(alert).toBeVisible();
        await expect(alert).toHaveAccessibleName(
          /The server could not complete the operation \(request\.params\)\.$/,
        );
        await expect(failure).not.toContainText("/secret/path");
        await shot(`takeover-failure-${kind}-${theme.id}-1280`);
      }
      await failure.getByRole("button", {
        name: "Dismiss notification",
        exact: true,
      }).click();
      await expect(failure).toHaveCount(0);
    }
  });
  await test.step("5/public-joined-notice-and-operation-toast", async () => {
    await page.goto(
      scenes + "/?scene=notices&server=" + encodeURIComponent(state.url),
    );
    await expect(page.locator("main")).toHaveAttribute("data-ready", "true");
    const rollbackFailure = async () => {
      const name = /^Rolling back conversation failed:/;
      const card = page.getByRole("region", { name: "Notifications" })
        .locator(".otk-toast")
        .filter({ has: page.getByRole("alert", { name }) });
      const alert = card.getByRole("alert", { name });
      await expect(alert).toHaveCount(1);
      await expect(alert).toHaveAccessibleName(
        /The requested rollback is no longer available/,
      );
      const details = card.getByRole("button", {
        name: "Details",
        exact: true,
      });
      await expect(details).toHaveAttribute("aria-expanded", "false");
      await details.click();
      await expect(card.locator(".otk-toast-details")).toContainText(
        "The requested rollback is no longer available",
      );
      await details.click();
      await expect(details).toHaveAttribute("aria-expanded", "false");
      return card;
    };
    const dismissFailure = async (
      card: Awaited<ReturnType<typeof rollbackFailure>>,
    ) => {
      await card.getByRole("button", {
        name: "Dismiss notification",
        exact: true,
      }).click();
      await expect(card).toHaveCount(0);
    };
    for (const theme of themes) {
      await paint(theme);
      let baseline: { row: number; notice: number; icon: number[] } | undefined;
      for (
        const mode of [
          "strip",
          "pending",
          "error",
          "notice",
          "notice-pending",
          "notice-error",
        ]
      ) {
        await page.locator(`[data-theme-notice=${mode}]`).click();
        await frames(page);
        if (["strip", "pending", "error"].includes(mode)) {
          // Reverted work belongs to the transcript, not the retired composer
          // overlay. Keep its state/geometry proof separate from joined feedback.
          const group = page.locator(".otk-messages .otk-revert-group");
          await expect(group).toHaveCount(1);
          await expect(group).toBeVisible();
          await expect(group).toHaveAttribute(
            "data-phase",
            mode === "pending"
              ? "staging"
              : mode === "error"
              ? "failed"
              : "saved",
          );
          await expect(group).toContainText("Captured prompt");
          await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
          const restore = group.getByRole("button", {
            name: "Restore conversation",
            exact: true,
          });
          const dismiss = group.getByRole("button", {
            name: "Dismiss revert",
            exact: true,
          });
          if (mode === "pending") {
            await expect(restore).toHaveCount(0);
            await expect(dismiss).toHaveCount(0);
          } else {
            await expect(restore).toBeEnabled();
            await expect(dismiss).toBeEnabled();
          }
          const failure = mode === "error"
            ? await rollbackFailure()
            : undefined;
          await expect(group).not.toHaveAttribute("role", "alert");
          expect(
            await group.evaluate((el) => {
              const r = el.getBoundingClientRect(),
                pane = el.closest(".otk-messages")!.getBoundingClientRect();
              return r.left >= pane.left && r.right <= pane.right &&
                r.top >= pane.top && r.bottom <= pane.bottom;
            }),
          ).toBe(true);
          await expectRuleThree(page);
          await shot(`joined-${mode}-${theme.id}-1280`);
          if (failure) await dismissFailure(failure);
          continue;
        }
        if (mode === "notice-error") {
          // D87 no longer draws an inline operation-error row. Prove the
          // unique owned alert and its disclosure without moving the composer.
          await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
          const before = await nativeInput(page);
          const failure = await rollbackFailure();
          expect(await nativeInput(page)).toEqual(before);
          await expectRuleThree(page);
          await shot(`joined-${mode}-${theme.id}-1280`);
          await dismissFailure(failure);
          continue;
        }
        if (mode === "notice-pending") {
          await expect(page.locator(".otk-composer-notice-row")).toHaveCount(0);
          await expect(page.locator(".otk-send-button"))
            .toHaveAccessibleDescription(/Saving response/);
          await expectRuleThree(page);
          await shot(`joined-${mode}-${theme.id}-1280`);
          continue;
        }
        await expect(page.locator(".otk-composer-notice")).toHaveCount(1);
        await expect(page.locator(".otk-composer-notice-row")).toHaveCount(1);
        const g = await page.locator(".otk-composer-notice").evaluate((el) => {
          const row = el.querySelector(".otk-composer-notice-row")!,
            text = row.querySelector(".otk-composer-notice-content")!,
            icon = row.querySelector(".otk-composer-notice-icon"),
            r = row.getBoundingClientRect(),
            t = text.getBoundingClientRect(),
            i = icon?.getBoundingClientRect(),
            n = el.closest(".otk-composer-feedback")!.getBoundingClientRect(),
            frame = document.querySelector(".otk-composer-frame")!
              .getBoundingClientRect(),
            input = document.querySelector(".otk-prompt-input")!
              .getBoundingClientRect(),
            send = document.querySelector(".otk-send-button")!
              .getBoundingClientRect(),
            destination = document.querySelector(".otk-composer-activity-slot")!
              .getBoundingClientRect(),
            transcript = document.querySelector(".otk-messages")!
              .getBoundingClientRect();
          return {
            row: r.height,
            notice: el.getBoundingClientRect().height,
            icon: i ? [i.width, i.height] : [],
            text: Math.abs(t.top + t.height / 2 - r.top - r.height / 2),
            iconOffset: i ? i.top + i.height / 2 - r.top - r.height / 2 : null,
            // Approved M1 notice flow: transcript, destination, notice, input.
            // 2.76: "The transparent header/notice frame uses the composer's
            // same border track". Match frames and the actual content edges.
            joined: n.left === frame.left && n.right === frame.right &&
              Math.abs(n.bottom - frame.top) <= 1 &&
              n.top >= destination.bottom - 1 &&
              n.top >= transcript.bottom - 1,
            contentInset: Math.max(
              Math.abs((i?.left ?? t.left) - input.left),
              Math.abs(r.right - send.right),
            ),
          };
        });
        baseline ??= { row: g.row, notice: g.notice, icon: g.icon };
        expect({ row: g.row, notice: g.notice, icon: g.icon }).toEqual(
          baseline,
        );
        expect(g.icon).toEqual([g.row, g.row]);
        expect(g.iconOffset).toBe(0);
        expect(g.text).toBeLessThanOrEqual(.5);
        expect(g.joined, `${theme.id}/${mode} joined frames`).toBe(true);
        expect(g.contentInset, `${theme.id}/${mode} shared content inset`)
          .toBeLessThanOrEqual(1);
        await expectRuleThree(page);
        await shot(`joined-${mode}-${theme.id}-1280`);
      }
    }
  });
  await test.step("6/public-content", async () => {
    await state.product("prefs.set", { key: "genericToolOutput", value: true });
    // D74: a recorded call belongs to its own reply's Work log, even when
    // several replies in the fixture publish the same kind of tool.
    const rowFor = async (id: string, selector: string) => {
      const row = await revealTool(page, selector, await workReply(page, id));
      await row.scrollIntoViewIfNeeded();
      return row;
    };
    const target = (panel: Locator, tool?: string) =>
      panel.locator(".otk-work-run").filter({
        has: page.locator(tool ? `[data-tool=${tool}]` : "[data-tool]"),
      }).locator(".otk-work-run-preview > .otk-chrome-meta:first-child");
    for (
      const name of [
        "tools",
        "files",
        "typed",
        "empty-results",
        "paths",
        "question-pending",
        "question-answered",
        "reading",
        "chips",
        "queued",
        "answered",
        "streaming",
        "complete",
        "interrupted",
        "recovery",
        "retry",
        "revert",
        "unreported",
        "disclosures",
        "metadata",
        "facts",
      ]
    ) {
      for (const theme of themes) {
        await test.step(`${name}/${theme.id}`, async () => {
          await select(name);
          await paint(theme);
          if (name === "unreported") {
            await expect(page.locator(".otk-model-picker > button"))
              .toContainText("Backend default (not reported)");
          }
          if (name === "retry") {
            await expect(
              page.locator(
                ".otk-session-crumb[aria-current] .otk-status-light",
              ),
            )
              .toHaveAccessibleName(/Retrying.*attempt 2/);
          }
          if (name === "disclosures") {
            const row = await rowFor("disclosure", "[data-tool=read]");
            const toggle = row.locator(".otk-tool-toggle");
            await expect(row.locator(".otk-tool-body .otk-code")).toHaveCount(
              0,
            );
            await toggle.click();
            await expect(row.locator(".otk-code")).toContainText(
              "foldedSecret",
            );
            await shot(`tool-disclosed-${theme.id}-1280`);
            await toggle.click();
            await expect(toggle).toHaveAttribute("aria-expanded", "false");
            await expect(row.locator(".otk-tool-body")).toHaveCount(0);
            await shot(`tool-folded-${theme.id}-1280`);
          }
          if (name === "metadata") {
            const panel = await openWork(await workReply(page, "metadata"));
            // D74 groups adjacent completed searches in one Work run. A
            // folded run's zero rendered rows says nothing about the counts.
            const group = panel.getByRole("button", {
              name: "Search 2 searches",
              exact: true,
            });
            await group.click();
            await expect(group).toHaveAttribute("aria-expanded", "true");
            const rows = (await controlledRegion(group)).locator(
              "[data-tool=search] .otk-tool-toggle",
            );
            await expect(rows).toHaveCount(2);
            await expect(rows.nth(0)).not.toContainText("0 matches");
            await expect(rows.nth(0)).not.toContainText("*");
            await expect(rows.nth(1).locator(".otk-tool-brief"))
              .toHaveText("0 matches");
            const patch = await rowFor("metadata", "[data-tool=patch]");
            await patch.locator(".otk-tool-toggle").click();
            await expect(patch.locator(".otk-diff"))
              .toHaveAttribute("aria-label", "Change Path not reported");
            await expect(target(panel, "patch"))
              .toHaveText("Path not reported");
            const external = await rowFor("metadata", "[data-tool=external]");
            await external.locator(".otk-tool-toggle").click();
            const output = external.locator("pre");
            expect((await output.innerText()).split("\n")).toHaveLength(15);
            await expect(
              external.locator(".otk-output-toggle"),
            ).toHaveCount(0);
          }
          if (name === "facts") {
            await page.locator(".otk-agent-picker > button").click();
            await page.locator(
              ".otk-agent-picker [data-picker-key=action] .otk-picker-option",
            ).click();
            const external = await rowFor("facts", "[data-tool=external]");
            await external.locator(".otk-tool-toggle").click();
            await expect(target(workPanel(page), "task"))
              .toHaveText("Unknown agent");
            await expect(external.locator("small")).toHaveText(
              "Output truncated.",
            );
            const agent = page.locator("[data-reply-source] .otk-entity-pill");
            await agent.hover();
            await expect(agent).toHaveCSS(
              "color",
              await token(page, "--otk-fg"),
            );
            await expect(page.locator(":popover-open .otk-entity-facts"))
              .toContainText("This reply");
            await page.mouse.move(1, 1);
            await page.keyboard.press("Escape");
            await expect(page.locator(".otk-agent-picker > button")).toHaveCSS(
              "color",
              await token(page, "--accent"),
            );
            await page.locator(".otk-agent-picker > button").click();
            for (
              const [name, color] of [
                ["action", await token(page, "--accent")],
                ["alternate", await token(page, "--secondary")],
                ["literal", "rgb(18, 171, 239)"],
              ]
            ) {
              await expect(
                page.locator(
                  `.otk-agent-picker [data-picker-key=${name}] .otk-picker-name`,
                ),
              ).toHaveCSS("color", color);
            }
            await shot(`content-facts-picker-${theme.id}-1280`);
            await page.keyboard.press("Escape");
          }
          if (name === "tools") {
            for (
              const [tool, replies] of [
                ["bash", [0]],
                ["read", [1]],
                // Native directory `read` is the public `search` list result.
                ["search", [2, 3, 4]],
                ["fetch", [5]],
                ["skill", [6]],
                ["external", [7]],
              ] as const
            ) {
              const selector =
                `[data-tool=${tool}][data-tool-status=completed]`;
              for (const index of replies) {
                const row = await rowFor(`reply-${index}`, selector);
                if (index === 0) {
                  const work = workPanel(page);
                  await expect(
                    work.getByRole("button", {
                      name: "Previous reply",
                      exact: true,
                    }),
                  ).toBeDisabled();
                  await expect(
                    work.getByRole("button", {
                      name: "Next reply",
                      exact: true,
                    }),
                  ).toBeEnabled();
                }
                const toggle = row.locator(".otk-tool-toggle");
                const body = row.locator(".otk-tool-body");
                if (tool === "bash" || tool === "external") {
                  await expect(toggle).toHaveAttribute(
                    "aria-expanded",
                    "false",
                  );
                  await expect(body).toHaveCount(0);
                  await shot(`tool-${tool}-collapsed-${theme.id}-1280`);
                }
                if (await toggle.getAttribute("aria-expanded") === "false") {
                  await toggle.click();
                }
                await expect(body).toBeAttached();
                if (tool === "bash" || tool === "external") {
                  await expect(row.locator(".otk-tool-output"))
                    .toHaveJSProperty(
                      "textContent",
                      tool === "bash"
                        ? Array.from({ length: 30 }, (_, i) => String(i + 1))
                          .join("\n") + "\n"
                        : Array.from(
                          { length: 15 },
                          (_, i) => `Generic line ${i + 1}`,
                        ).join("\n"),
                    );
                }
                if (index === replies[0]) {
                  await shot(`tool-${tool}-${theme.id}-1280`);
                }
              }
            }
            for (
              const [tool, index] of [["bash", 8], ["websearch", 9]] as const
            ) {
              const row = await rowFor(
                `reply-${index}`,
                `[data-tool=${tool}][data-tool-status=denied]`,
              );
              if (tool === "websearch") {
                await expect(row).not.toContainText("count unavailable");
              }
              await shot(`tool-${tool}-denied-${theme.id}-1280`);
            }
            const failure = await rowFor(
              "reply-10",
              "[data-tool=read][data-tool-status=error]",
            );
            const work = workPanel(page);
            await expect(
              work.getByRole("button", { name: "Previous reply", exact: true }),
            ).toBeEnabled();
            await expect(
              work.getByRole("button", { name: "Next reply", exact: true }),
            ).toBeDisabled();
            await failure.getByRole("button", { name: "Details", exact: true })
              .click();
            await expect(failure.locator(".otk-failure-detail-body"))
              .toBeVisible();
          }
          if (["typed", "empty-results", "paths"].includes(name)) {
            const ids = name === "typed"
              ? ["result-0", "result-1", "result-2", "result-3"]
              : name === "paths"
              ? [
                "false-read",
                "false-list",
                "false-glob",
                "true-read",
                "true-list",
                "true-glob",
                "cwd",
              ]
              : ["empty"];
            for (const id of ids) {
              const panel = await openWork(await workReply(page, id));
              const toggles = panel.locator(".otk-tool-toggle");
              await expect(toggles).toHaveCount(id === "empty" ? 2 : 1);
              for (const toggle of await toggles.all()) {
                if (
                  await toggle.getAttribute("aria-expanded") === "false"
                ) await toggle.click();
              }
              await expect(panel.locator(".otk-tool-summary"))
                .toHaveCount(0);
              if (name === "paths") {
                await expect(target(panel))
                  .toHaveText(
                    id === "cwd"
                      ? "pwd"
                      : id === "false-read"
                      ? "src/probe.txt"
                      : id.startsWith("false-")
                      ? "src"
                      : id === "true-read"
                      ? "/outside/probe.txt"
                      : "/outside",
                  );
              }
              await shot(`result-${id}-${theme.id}-1280`);
            }
            if (name === "typed") {
              const read = await rowFor("result-0", "[data-tool=read]");
              const toggle = read.locator(".otk-tool-toggle");
              if (await toggle.getAttribute("aria-expanded") === "false") {
                await toggle.click();
              }
              await read.locator(".otk-code").scrollIntoViewIfNeeded();
              await expect(read.locator(".otk-code-numbers"))
                .toHaveText("2\n3");
              await expect(
                read.locator("[data-tool-result-meta]"),
              ).toHaveText("2-3 of 4 lines \u00b7 More available");
              await expect(read.locator(".otk-token").first())
                .toBeAttached();
              // D74 puts the result in the resizable Work rail. The default
              // 320px rail clips this entire marker; inspect it at the same
              // supported 480px panel width exercised by the chrome sweep.
              await state.product("layout.patch", { rightWidth: 480 });
              await expect.poll(() =>
                read.locator("code").evaluate((el) => {
                  const walker = document.createTreeWalker(
                    el,
                    NodeFilter.SHOW_TEXT,
                  );
                  for (
                    let node = walker.nextNode();
                    node;
                    node = walker.nextNode()
                  ) {
                    const start = node.textContent!.indexOf(
                      "otk_result_marker",
                    );
                    if (start < 0) continue;
                    const range = document.createRange();
                    range.setStart(node, start);
                    range.setEnd(node, start + "otk_result_marker".length);
                    const r = range.getBoundingClientRect(),
                      viewport = el.closest(".otk-work-list")!
                        .getBoundingClientRect(),
                      token = node.parentElement!.closest<HTMLElement>(
                        ".otk-token",
                      );
                    return r.top >= viewport.top &&
                      r.bottom <= viewport.bottom && r.left >= viewport.left &&
                      r.right <= viewport.right && !!token?.style.color &&
                      getComputedStyle(token).color !== "rgba(0, 0, 0, 0)";
                  }
                  return false;
                })
              ).toBe(true);
              await state.product("layout.patch", { rightWidth: 320 });
              await expect(read.locator(".otk-tool-summary")).toHaveCount(0);
            }
            if (name === "empty-results") {
              const panel = workPanel(page);
              await expect(panel.locator("[data-tool=read] .otk-tool-body"))
                .toContainText("No lines returned");
              await expect(panel.locator("[data-tool=search] .otk-tool-output"))
                .toHaveText("No results");
              await expect(
                panel.locator("[data-tool=search] [data-tool-result-meta]"),
              ).toHaveText("Offset 3 \u00b7 1 entry total");
              await expect(
                panel.locator("[data-tool=read] [data-tool-result-meta]"),
              ).toHaveText("1 line total \u00b7 More available");
            }
          }
          if (name.startsWith("question-")) {
            const panel = await openWork(await workReply(page, "forms"));
            for (
              const toggle of await panel.locator(".otk-tool-toggle").all()
            ) {
              if (await toggle.getAttribute("aria-expanded") === "false") {
                await toggle.click();
              }
            }
            await expect(panel.locator(".otk-todos li")).toHaveCount(4);
            expect(
              await panel.locator(".otk-todos li").evaluateAll((els) =>
                els.map((el) => el.getAttribute("data-todo-status"))
              ),
            ).toEqual(["pending", "in_progress", "completed", "cancelled"]);
            await expect(panel.locator(".otk-questions")).toContainText(
              name.endsWith("answered") ? "Typed" : "Awaiting answer",
            );
            await expect(
              panel.locator(".otk-questions button,.otk-questions input"),
            ).toHaveCount(0);
          }
          if (name === "files") {
            const edit = await rowFor("reply-0", "[data-tool=edit]");
            const diff = edit.locator(".otk-diff");
            await diff.scrollIntoViewIfNeeded();
            for (const style of ["split", "unified"] as const) {
              await state.product("prefs.set", {
                key: "diffWrap",
                value: style === "split",
              });
              await state.product("prefs.set", {
                key: "diffStyle",
                value: style,
              });
              await expect(diff).toHaveAttribute("data-diff-style", style);
              if (style === "split") {
                await expect(diff).toHaveClass(/otk-diff-wrap/);
              } else {
                await expect(diff).not.toHaveClass(/otk-diff-wrap/);
              }
              await diff.scrollIntoViewIfNeeded();
              if (style === "split") {
                expect(
                  await diff.locator(".otk-diff-split-row").first().evaluate(
                    (el) => {
                      const a = el.children[0].getBoundingClientRect(),
                        b = el.children[1].getBoundingClientRect();
                      return Math.max(
                        Math.abs(a.height - b.height),
                        Math.abs(a.top - b.top),
                      );
                    },
                  ),
                ).toBeLessThanOrEqual(.5);
              }
              await shot(`content-files-${style}-${theme.id}-1280`);
            }
            const write = await rowFor("reply-1", "[data-tool=write]");
            await write.locator(".otk-code").scrollIntoViewIfNeeded();
            // Like the legacy file scene, join worker projection at the
            // rendered consumer rather than worker/WASM download completion.
            await expect.poll(() =>
              write.locator(".otk-token").evaluateAll((
                els,
              ) =>
                els.some((el) =>
                  !!(el as HTMLElement).style.color &&
                  getComputedStyle(el).color !== "rgba(0, 0, 0, 0)"
                )
              )
            ).toBe(true);
            await expect(write.locator(".otk-code-numbers"))
              .toBeAttached();
            await expect(write.locator(".otk-diagnostics"))
              .toContainText("fixture diagnostic");
            await shot(`content-write-${theme.id}-1280`);
            const patch = await rowFor("reply-2", "[data-tool=patch]");
            expect(
              await patch.locator(".otk-diff").evaluateAll(
                (els) => els.map((el) => el.getAttribute("data-file-status")),
              ),
            ).toEqual(["added", "modified", "deleted", "moved"]);
          }
          if (name === "chips") {
            const boundary = page.locator(
              '.otk-boundary[data-native-record="compaction"]',
            );
            await expect(boundary).toBeVisible();
            await expect(boundary).toHaveAccessibleName("Context compacted");
            await expect(boundary.getByRole("button")).toHaveCount(0);
            await expect(boundary.locator(".otk-boundary-card")).toHaveCount(0);
            await expect(
              page.locator(
                '.otk-user-bubble .otk-boundary[data-native-record="compaction"]',
              ),
            ).toHaveCount(0);
            await expect(page.locator(".otk-messages")).toContainText(
              "File: fixture.txt",
            );
            await expect(page.locator(".otk-messages")).toContainText(
              "Agent: general",
            );
          }
          if (name === "reading") {
            const bubble = ".otk-user-bubble";
            const prose = "[data-message=reading] .otk-text p";
            // CodeBlock owns the outer lane edges; .otk-code now measures
            // only the inset text inside its frame.
            const code = "[data-message=reading] .otk-code-block";
            // The transcript and its nested blocks have zero overscan. Compare
            // inline geometry after acquiring each row, not at one scrollTop.
            const bounds = async (selector: string) => {
              await reveal(page, selector);
              return await page.locator(selector).evaluate((el) => {
                const { left, right, width } = el.getBoundingClientRect();
                return { left, right, width };
              });
            };
            for (const width of [1280, 1600, 2000]) {
              await page.setViewportSize({ width, height: 1100 });
              const bubbleBox = await bounds(bubble);
              const proseBox = await bounds(prose);
              const typography = await page.locator(prose).evaluate((el) => {
                const p = getComputedStyle(el);
                return {
                  font: p.fontFamily,
                  prose: [p.fontSize, p.lineHeight],
                };
              });
              const codeBox = await bounds(code);
              const g = await page.evaluate(() => {
                const el = (s: string) => document.querySelector(s)!,
                  rect = (s: string) => el(s).getBoundingClientRect(),
                  lane = rect(".otk-message-flow"),
                  scroll = rect(".otk-messages"),
                  composer = rect(".otk-composer"),
                  s = getComputedStyle(el(".otk-messages"));
                return {
                  lane: [lane.left, lane.right, lane.width],
                  expected: Math.min(
                    736,
                    el(".otk-messages").clientWidth -
                      parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
                  ),
                  centered: Math.abs(
                    lane.left + lane.right - scroll.left - scroll.right,
                  ),
                  composer: [composer.left, composer.right],
                  border: getComputedStyle(el(".otk-composer")).borderTopWidth,
                  radius: getComputedStyle(el(".otk-composer")).borderRadius,
                };
              });
              expect(g.lane[2]).toBe(g.expected);
              expect(g.centered).toBeLessThan(1);
              expect(Math.abs(g.lane[0] - g.composer[0])).toBeLessThanOrEqual(
                .5,
              );
              expect(Math.abs(g.lane[1] - g.composer[1])).toBeLessThanOrEqual(
                .5,
              );
              expect(bubbleBox.width).toBeLessThanOrEqual(g.lane[2] * .8 + .5);
              expect(Math.abs(bubbleBox.right - g.lane[1])).toBeLessThan(.5);
              expect(Math.abs(proseBox.width - codeBox.width))
                .toBeLessThanOrEqual(.5);
              expect(Math.abs(proseBox.left - codeBox.left))
                .toBeLessThanOrEqual(.5);
              expect(typography.font).toContain("IBM Plex Sans");
              expect(
                await page.locator(".otk-message-footer").first().evaluate((
                  el,
                ) => getComputedStyle(el).fontFamily),
              ).toContain("IBM Plex Sans");
              expect(await page.locator(".otk-session-view").innerText()).not
                .toMatch(
                  /Enter to send|Shift\+Enter for newline|1 \/ 2 \/ 3|j\/k select/,
                );
              expect(typography.prose).toEqual(["14px", "24px"]);
              expect([g.border, g.radius]).toEqual(["1px", "20px"]);
              await expect(page.locator(".otk-role-label")).toHaveCount(0);
              await shot(`reading-${theme.id}-${width}`);
            }
            await page.setViewportSize({ width: 1280, height: 900 });
            const reply = await workReply(page, "reading");
            const strip = reply.locator(".otk-work-strip");
            await expect(strip.getByText("Work log", { exact: true }))
              .toBeVisible();
            await expect(strip.locator("[data-run]").first()).toBeVisible();
            await shot(`work-strip-${theme.id}-1280`);
            const panel = await openWork(reply);
            await expect(target(panel, "task"))
              .toHaveText("Unknown agent");
            await shot(`work-expanded-${theme.id}-1280`);
            await page.getByRole("tab", { name: "Sessions", exact: true })
              .click();
            await expect(workPanel(page)).toHaveCount(0);
          }
          if (name === "streaming") {
            await expect(page.locator(".otk-response-progress")).toHaveCount(1);
            expect(
              await page.locator(".otk-response-progress").evaluate((el) => {
                const content = el.closest(".otk-message-content")!,
                  r = el.getBoundingClientRect(),
                  prior = el.previousElementSibling!.getBoundingClientRect(),
                  footer = el.closest("[data-message]")!.querySelector(
                    "footer",
                  )!.getBoundingClientRect();
                return content.lastElementChild === el &&
                  r.top >= prior.bottom && r.bottom <= footer.top &&
                  getComputedStyle(el).position === "static" &&
                  !document.querySelector(
                    "[data-message=earlier] .otk-response-progress",
                  );
              }),
            ).toBe(true);
            await expect(page.locator(".otk-response-glimmer")).toHaveCSS(
              "display",
              "none",
            );
            await expect(page.locator(".otk-response-progress-text"))
              .toHaveText("response in progress");
            await state.product("prefs.set", {
              key: "animationsOff",
              value: false,
            });
            await page.emulateMedia({ reducedMotion: "no-preference" });
            await expect(page.locator(".otk-response-glimmer")).toHaveCSS(
              "height",
              "2px",
            );
            await expect(page.locator(".otk-response-glimmer")).toBeVisible();
            expect(
              await page.locator(".otk-response-glimmer").evaluate((el) =>
                el.getBoundingClientRect().width ===
                  el.closest(".otk-message-content")!.getBoundingClientRect()
                    .width
              ),
            ).toBe(true);
            expect(
              await page.locator(".otk-response-glimmer").evaluate((el) =>
                getComputedStyle(el).animationName
              ),
            ).not.toBe("none");
            await page.emulateMedia({ reducedMotion: "reduce" });
            await expect(page.locator(".otk-response-progress-text")).toHaveCSS(
              "display",
              "flex",
            );
            await expect(page.locator(".otk-response-progress-text")).toHaveCSS(
              "height",
              "20px",
            );
            await expect(page.locator(".otk-response-glimmer")).toHaveCSS(
              "animation-name",
              "none",
            );
            await state.product("prefs.set", {
              key: "animationsOff",
              value: true,
            });
            await page.emulateMedia({ reducedMotion: "no-preference" });
          }
          if (name === "queued" || name === "answered") {
            await expect(page.locator(".otk-queued")).toHaveCount(
              name === "queued" ? 1 : 0,
            );
            const agent = page.locator("[data-reply-source] .otk-entity-pill")
              .first();
            await agent.hover();
            await expect(agent).toHaveCSS(
              "color",
              await token(page, "--otk-fg"),
            );
            await expect(page.locator(":popover-open .otk-entity-facts"))
              .toContainText("This reply");
            await page.mouse.move(1, 1);
            await page.keyboard.press("Escape");
            await expect(page.locator("[data-role=user]").first()).toHaveCSS(
              "border-left-width",
              "0px",
            );
          }
          if (name === "complete" || name === "interrupted") {
            await expect(page.locator(".otk-response-progress")).toHaveCount(0);
          }
          if (name === "interrupted") {
            await expect(page.locator("[data-message=reply] footer"))
              .toContainText("interrupted");
          }
          if (name === "recovery") {
            await expect(
              page.locator(
                "[data-message=reading] .otk-feedback-status[role=status]",
              ),
            ).toHaveText(
              "Refreshing response...",
            );
          }
          if (name === "revert") {
            await expect(page.locator(".otk-revert-group")).toHaveAttribute(
              "data-boundary",
              "prompt",
            );
            const joined = await page.evaluate(() => {
              const group = document.querySelector(".otk-revert-group")!;
              const a = document.querySelector(".otk-messages")!
                  .getBoundingClientRect(),
                b = document.querySelector(".otk-composer-dock")!
                  .getBoundingClientRect();
              return [
                !!group.closest(".otk-messages"),
                getComputedStyle(group).position !== "absolute",
                a.bottom <= b.top + 1,
              ];
            });
            expect(joined).toEqual([true, true, true]);
            expect(
              await page.evaluate(() =>
                document.querySelector(".otk-prompt")!.getBoundingClientRect()
                  .top >=
                  document.querySelector(".otk-composer-input")!
                    .getBoundingClientRect().top
              ),
            ).toBe(true);
            await page.locator(".otk-revert-group .otk-record-group-toggle")
              .click();
            await expect(page.locator(".otk-revert-records")).toContainText(
              "revert.txt",
            );
          }
          await shot(`content-${name}-${theme.id}-1280`);
        });
      }
    }
  });
  await test.step("5-6/public-style-boundaries", async () => {
    for (
      const scene of [
        "notice-lifetime",
        "feedback-owners",
        "requests",
        "prose",
        "journal",
        "siblings",
      ]
    ) {
      await page.goto(
        scenes + "/styles/?scene=" + scene + "&server=" +
          encodeURIComponent(state.url),
      );
      await expect(page.locator("html")).toHaveAttribute("data-ready", "true");
      for (const theme of themes) {
        await paint(theme);
        if (scene === "notice-lifetime") {
          await page.evaluate(
            "styleTest.resetNotice();styleTest.settleNotice()",
          );
          const disclosure = page.locator(
            ".otk-revert-group .otk-record-group-toggle",
          );
          // Publications retain disclosure state across theme paints.
          if (await disclosure.getAttribute("aria-expanded") !== "true") {
            await disclosure.click();
          }
          await expect(disclosure).toHaveAttribute("aria-expanded", "true");
          await expect(page.locator(".otk-revert-restore"))
            .toBeVisible();
        }
        if (scene === "feedback-owners") {
          await page.evaluate(
            "styleTest.mountFeedback(true);styleTest.feedbackOwner(1);styleTest.emitFeedback(1,'connection')",
          );
          await expect(page.locator(".is-reconnecting")).toHaveText(
            "Replacement target",
          );
        }
        if (scene === "requests") {
          for (const width of [1280, 800]) {
            await page.setViewportSize({ width, height: 700 });
            await frames(page);
            let baseline: number[][] | undefined;
            for (const status of ["clear", "pending", "error"]) {
              await page.evaluate(`styleTest.feedback('${status}')`);
              await frames(page);
              const rects = await page.locator(
                ".request-feedback-form input,#task-feedback",
              ).evaluateAll((els) =>
                els.map((el) => {
                  const r = el.getBoundingClientRect();
                  return [r.x, r.y, r.width, r.height];
                })
              );
              baseline ??= rects;
              expect(rects.slice(0, -1)).toEqual(baseline.slice(0, -1));
              expect(rects.at(-1)!.slice(0, 3)).toEqual(
                baseline.at(-1)!.slice(0, 3),
              );
              if (status === "error") {
                // Structured facts grow in their reserved post-control track;
                // the field and feedback origin must not move.
                expect(rects.at(-1)![3]).toBeGreaterThanOrEqual(
                  baseline.at(-1)![3],
                );
                await expect(
                  page.locator("#task-feedback .otk-failure-content"),
                )
                  .toBeVisible();
              } else expect(rects.at(-1)).toEqual(baseline.at(-1));
              const centres = await page.evaluate(() => {
                const pane = document.querySelector(".request-feedback-pane")!,
                  p = pane.getBoundingClientRect(),
                  content = pane.querySelector(".otk-pane-state-content")!,
                  group = content.getBoundingClientRect(),
                  rows = Array.from(
                    document.querySelector(".otk-operation-feedback")!.children,
                  ).map((el) => {
                    const r = el.getBoundingClientRect();
                    return r.y + r.height / 2;
                  });
                return [
                  Math.abs((p.left + p.right - group.left - group.right) / 2),
                  Math.abs((p.top + p.bottom - group.top - group.bottom) / 2),
                  Math.max(...rows) - Math.min(...rows),
                  group.width > 0 && group.height > 0 &&
                    getComputedStyle(content).textAlign === "left"
                    ? 0
                    : Infinity,
                ];
              });
              for (const delta of centres) expect(delta).toBeLessThan(1);
              await expectRuleThree(page);
              if (status === "error") {
                expect(await token(page, "--otk-danger")).not.toBe(
                  await token(page, "--otk-focus"),
                );
                await expect(page.locator(".otk-operation-feedback")).toHaveCSS(
                  "color",
                  await token(page, "--otk-fg"),
                );
                const notice = page.locator(".otk-operation-feedback");
                await expect(notice.locator(".otk-failure-signal")).toHaveCount(
                  0,
                );
                await expect(notice.locator(".otk-composer-notice-icon svg"))
                  .toHaveCSS("color", await token(page, "--otk-danger"));
              }
              await shot(`notice-${status}-${theme.id}-${width}`);
            }
          }
          await page.setViewportSize({ width: 1280, height: 900 });
        }
        if (scene === "prose") {
          await page.evaluate("styleTest.conceal(false)");
          const values = await page.evaluate(() =>
            ["standalone", "reasoning", "textpart"].map((id) => {
              const el = document.getElementById(id)!,
                p = el.querySelector("p")!,
                s = getComputedStyle(p);
              return [
                s.fontSize,
                s.lineHeight,
                getComputedStyle(p.querySelector("code")!).backgroundColor,
                getComputedStyle(p.querySelector("strong")!, "::before")
                  .content,
                getComputedStyle(el.querySelector("blockquote")!)
                  .borderLeftWidth,
                getComputedStyle(el.querySelector("pre")!).lineHeight,
              ];
            })
          );
          for (const value of values) {
            expect(value).toEqual(values[0]);
            expect([value[0], value[1], ...value.slice(3)]).toEqual([
              "14px",
              "24px",
              '"**"',
              "2px",
              "20px",
            ]);
          }
          await expect(page.locator("#standalone pre")).toHaveCSS(
            "content",
            '"```"',
            { pseudo: "before" },
          );
          await page.evaluate(
            "styleTest.conceal(true);document.body.classList.add('otk-unconcealed')",
          );
          await expect(page.locator("#textpart strong")).toHaveCSS(
            "content",
            "none",
            { pseudo: "before" },
          );
          await expect(page.locator("#standalone strong")).toHaveCSS(
            "content",
            "none",
            { pseudo: "before" },
          );
          await expect(page.locator("#standalone pre")).toHaveCSS(
            "content",
            "none",
            { pseudo: "before" },
          );
          await page.evaluate(
            "document.body.classList.remove('otk-unconcealed');styleTest.conceal(false)",
          );
        }
        if (scene === "journal") {
          for (
            const toggle of await page.getByRole("button", {
              name: /^Requested scope/,
            }).all()
          ) {
            if (await toggle.getAttribute("aria-expanded") !== "true") {
              await toggle.click();
            }
            await expect(toggle).toHaveAttribute("aria-expanded", "true");
          }
          const values = await page.evaluate(() =>
            ["summary", "activity"].map((id) =>
              Array.from(
                document.getElementById(id)!.querySelectorAll(
                  ".otk-permission-summary li",
                ),
              ).map((el) => {
                const s = getComputedStyle(el);
                return [
                  s.display,
                  s.paddingBottom,
                  s.borderBottomWidth,
                  s.flexDirection,
                  s.listStyleType,
                  el.getBoundingClientRect().height,
                ].join("|");
              })
            )
          );
          expect(values[0]).toHaveLength(4);
          expect(values[1]).toEqual(values[0]);
        }
        if (scene === "siblings") {
          const strip = page.getByRole("button", {
            name: "Work log: 1 action. Check output",
          });
          await expect(strip).toHaveCSS("display", "inline-grid");
          await expect(strip.locator("[data-run]")).toHaveAttribute(
            "title",
            /Check output/,
          );
          await expect(page.locator(".otk-view-header")).toHaveCSS(
            "display",
            "flex",
          );
          await expect(page.locator(".otk-empty")).toHaveCSS("padding", "12px");
          const disclosure = page.locator(
            ".otk-revert-group .otk-record-group-toggle",
          );
          if (await disclosure.getAttribute("aria-expanded") !== "true") {
            await disclosure.click();
          }
          const file = page.locator(".otk-revert-records .otk-control-row")
            .filter({ has: page.locator(".otk-path") });
          await expect(file).toHaveCount(1);
          await expect(file.locator(".otk-path")).toHaveText("src/owner.ts");
          await expect(file.locator(".otk-diff-add")).toHaveText("+3");
          await expect(file.locator(".otk-diff-del")).toHaveText("\u22121");
          const colors = await file.evaluate((element) =>
            [".otk-path", ".otk-diff-add", ".otk-diff-del"].map((selector) =>
              getComputedStyle(
                element.querySelector(selector)!,
              ).color
            )
          );
          expect(colors[1]).not.toBe(colors[0]);
          expect(colors[2]).not.toBe(colors[0]);
          await disclosure.click();
          await expect(file).toHaveCount(0);
        }
        await shot(`public-${scene}-${theme.id}-1280`);
      }
    }
  });
}
