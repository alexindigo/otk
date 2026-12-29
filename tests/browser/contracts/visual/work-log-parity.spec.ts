// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseWsTestFrame } from "../../../support/ws-frame.ts";
import type { Page, TestInfo } from "@playwright/test";
import type {
  AssistantMessage,
  Message,
  MessagePage,
  ProjectSummary,
  ServerFrame,
} from "@otk/protocol";
import { transformFixtureInbox } from "../../../support/inbox-bulk.ts";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession } from "../../fixtures/wire.ts";
import { contextMenu, dismiss, pick, rightClick } from "../../pages/menus.ts";
import {
  openLatestWork,
  prompt,
  settledNativeReply,
} from "../../pages/transcript.ts";

const tags = { tag: ["@visual", "@isolated"] };
const themes = {
  dark: "otk-dark",
  linen: "otk-light",
  stone: "otk-light-stone",
};
const regions = [
  ".otk-stage",
  ".otk-work-strip",
  ".otk-work-strip [data-run]",
  ".otk-reply-end",
  ".otk-message-footer",
  '#otk-panel-content[aria-label="Work log"]',
  "[data-work-run]",
  ".otk-tool-toggle",
  '[role="menu"]',
  ".otk-saved-message",
];
const strip = (page: Page) => page.locator(".otk-work-strip").last();
const panel = (page: Page) => page.getByRole("tabpanel", { name: "Work log" });
const fixed = new Date("2026-11-27T19:45:00.000Z");

test.use({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 1,
  locale: "en-US",
  timezoneId: "America/Los_Angeles",
  reducedMotion: "reduce",
});

async function setup(state: TestState, page: Page, id: string) {
  await page.clock.setFixedTime(fixed);
  await state.product("prefs.set", { key: "animationsOff", value: true });
  await openSession(state, page, id, {
    leftCollapsed: false,
    rightCollapsed: true,
  });
}

async function nameProject(state: TestState) {
  const project = await state.product("project.settings", {
    directory: state.directory,
  });
  await state.product("project.update", {
    ...project,
    patch: { name: "Work review project" },
  });
}

// Reuse the normal message-page and update route; only fixture data is frozen.
// The held variant is for screenshots, not a substitute for the native live journey.
async function replay(
  page: Page,
  frameMessage: (message: Message) => Message,
  revertAt?: number,
  projectDirectory?: string,
) {
  await page.routeWebSocket("**/ws", (socket) => {
    const server = socket.connectToServer();
    const nameInboxProject = transformFixtureInbox((frame) => {
      const summaries = frame.t === "inbox.snapshot"
        ? Object.values(frame.inbox.summaries ?? {})
        : frame.t === "inbox.summaries"
        ? frame.summaries
        : [];
      const project: ProjectSummary | undefined = summaries.find((summary) =>
        summary.directory === projectDirectory
      );
      if (!project) return frame;
      project.presentation = { id: "project", name: "Work review project" };
      return { ...frame };
    });
    const pageItems = (page: MessagePage) => {
      page.items = page.items.map(frameMessage);
      if (page.session.revert?.prompt && revertAt !== undefined) {
        page.session.revert.prompt.time = revertAt;
      }
    };
    server.onMessage((data) => {
      const packet = parseWsTestFrame<ServerFrame>(data);
      const frame = projectDirectory ? nameInboxProject(packet) : packet;
      if (frame.t === "content" && frame.event.op === "message.upsert") {
        frame.event.message = frameMessage(frame.event.message);
      } else if (
        frame.t === "content" && frame.event.op === "session.revert" &&
        frame.event.prompt && revertAt !== undefined
      ) {
        frame.event.prompt.time = revertAt;
      } else if (
        frame.t === "load.chunk" && frame.data.kind === "message-page" &&
        frame.data.page
      ) {
        pageItems(frame.data.page);
      } else if (frame.t === "request.result" && frame.outcome.ok) {
        const result = frame.outcome.result as Partial<MessagePage> | null;
        if (result?.clock && result.sessionID && Array.isArray(result.items)) {
          pageItems(result as MessagePage);
        } else if (
          revertAt !== undefined && result && typeof result === "object" &&
          "revert" in result
        ) {
          const session = result as unknown as MessagePage["session"];
          if (session.revert?.prompt) session.revert.prompt.time = revertAt;
        }
      }
      socket.send(JSON.stringify(frame));
    });
  });
}

function fixedRun(
  message: Message,
  variant: "live" | "failed" | "helper",
): Message {
  if (
    message.id !== "reply" && message.id !== "reply-followup" &&
    message.id !== "prompt"
  ) return message;
  const start = fixed.getTime() - 8_000;
  if (message.role !== "assistant") {
    return { ...message, time: { created: start - 2_000 } };
  }
  const reply = message as AssistantMessage;
  const parts = reply.parts.map((part): AssistantMessage["parts"][number] => {
    if (part.kind !== "tool") return part;
    const call = part.call;
    if (call.tool !== "bash") {
      return {
        ...part,
        call: { ...call, time: { start: start - 900, end: start - 100 } },
      };
    }
    if (variant === "helper") {
      return {
        ...part,
        call: {
          tool: "task",
          callID: call.callID,
          status: "completed",
          description: "Inspect the project with a helper",
          agent: "explore",
          childSessionID: "tstv1-second",
          time: { start, end: start + 4_000 },
        },
      };
    }
    if (variant === "failed") {
      return {
        ...part,
        call: {
          ...call,
          status: "error",
          exitCode: 7,
          error: "Exited with code 7",
          description: "Verify the expected failure",
          time: { start, end: start + 2_000 },
        },
      };
    }
    return {
      ...part,
      call: {
        ...call,
        status: "running",
        description: "Inspect the active directory",
        time: { start },
      },
    };
  });
  return {
    ...reply,
    parts,
    time: {
      created: start - 1_000,
      completed: variant === "live" ? undefined : start + 6_000,
    },
  };
}

async function sample(page: Page) {
  return await page.evaluate((selectors) => {
    const rect = (element: Element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return [x, y, width, height];
    };
    return selectors.flatMap((selector) =>
      Array.from(document.querySelectorAll<HTMLElement>(selector))
        .filter((element) => element.getClientRects().length > 0)
        .map((element) => ({
          selector,
          rect: rect(element),
          text: selector === ".otk-stage" ? "" : element.innerText,
          aria: [
            "aria-label",
            "aria-current",
            "aria-expanded",
            "aria-disabled",
            "inert",
          ].map((name) => element.getAttribute(name)),
          focused: document.activeElement === element,
        }))
    );
  }, regions);
}

async function compare(page: Page, left: Buffer, right: Buffer) {
  return await page.evaluate(async ([left, right]) => {
    async function read(base64: string) {
      const image = new Image();
      image.src = `data:image/png;base64,${base64}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d")!;
      context.drawImage(image, 0, 0);
      return {
        context,
        pixels: context.getImageData(0, 0, image.width, image.height),
      };
    }
    const a = await read(left), b = await read(right);
    if (
      a.pixels.width !== b.pixels.width || a.pixels.height !== b.pixels.height
    ) {
      throw new Error("Capture dimensions differ");
    }
    const diff = b.context.createImageData(b.pixels.width, b.pixels.height);
    let mismatched = 0;
    for (let i = 0; i < diff.data.length; i += 4) {
      const same = [0, 1, 2, 3].every((n) =>
        a.pixels.data[i + n] === b.pixels.data[i + n]
      );
      if (same) continue;
      mismatched++;
      diff.data[i] = 255;
      diff.data[i + 3] = 255;
    }
    b.context.putImageData(diff, 0, 0);
    return {
      mismatched,
      diff: mismatched
        ? b.context.canvas.toDataURL().split(",", 2)[1]
        : undefined,
    };
  }, [left.toString("base64"), right.toString("base64")]);
}

function compareGeometry(
  actual: Awaited<ReturnType<typeof sample>>,
  expected: typeof actual,
) {
  expect(actual.map(({ rect: _, ...facts }) => facts)).toEqual(
    expected.map(({ rect: _, ...facts }) => facts),
  );
  actual.forEach(({ selector, rect }, i) => {
    expect(
      Math.max(
        ...rect.map((value, n) => Math.abs(value - expected[i].rect[n])),
      ),
      selector,
    )
      .toBeLessThanOrEqual(.5);
  });
}

async function capture(
  state: TestState,
  page: Page,
  info: TestInfo,
  name: string,
  ready?: () => Promise<void>,
) {
  const phase = process.env.OTK_WORK_PARITY_PHASE;
  const directory = process.env.OTK_WORK_PARITY_DIR;
  if (phase && (!directory || !["before", "after"].includes(phase))) {
    throw new Error(
      "A before/after parity phase needs its persistent evidence directory",
    );
  }
  if (directory) await mkdir(directory, { recursive: true });
  // Inline layout can move an interactive row under the last click position.
  // Keep keyboard focus (including sheet Back) and let pointer hover settle.
  await page.mouse.move(0, 0);
  await expect(page.locator(".otk-work-strip:hover")).toHaveCount(0);
  const cdp = phase ? await page.context().newCDPSession(page) : undefined;
  // Read the painted surface without Playwright's temporary viewport override.
  // The override was changing a composer corner pixel on untouched ride.
  const screenshot = async (path: string) => {
    const { cssContentSize } = await cdp!.send("Page.getLayoutMetrics");
    const { data } = await cdp!.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { ...cssContentSize, scale: 1 },
    });
    const bytes = Buffer.from(data, "base64");
    expect(bytes.readUInt32BE(16)).toBe(page.viewportSize()!.width);
    expect(bytes.readUInt32BE(20)).toBe(page.viewportSize()!.height);
    await writeFile(path, bytes);
    return bytes;
  };
  try {
    for (const [theme, id] of Object.entries(themes)) {
      await state.product("prefs.set", { key: "theme", value: id });
      await expect(page.locator("html")).toHaveAttribute("data-otk-theme", id);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done))
        );
      });
      await ready?.();
      const facts = await sample(page);
      expect(facts.length).toBeGreaterThan(1);
      if (!phase || !directory) continue;
      const key = `${name}-${theme}`;
      const stem = join(directory, `${phase}-${key}`);
      const image = await screenshot(stem + ".png");
      await writeFile(stem + ".json", JSON.stringify(facts, null, 2));
      const reference = join(directory, `before-${key}`);
      const other = phase === "before"
        ? await screenshot(stem + "-repeat.png")
        : await readFile(reference + ".png");
      const pixels = await compare(page, image, other);
      await writeFile(
        stem + "-pixels.json",
        JSON.stringify({ mismatched: pixels.mismatched }),
      );
      if (pixels.diff) {
        await writeFile(stem + "-diff.png", Buffer.from(pixels.diff, "base64"));
      }
      await info.attach(key, { path: stem + ".png", contentType: "image/png" });
      expect.soft(pixels.mismatched, key).toBe(0);
      compareGeometry(
        phase === "before" ? await sample(page) : facts,
        phase === "before"
          ? facts
          : JSON.parse(await readFile(reference + ".json", "utf8")),
      );
    }
  } finally {
    await cdp?.detach();
  }
}

test.describe("finished work and opening paths", () => {
  test.use({ profile: "contract-menus-content" });
  test(
    "visual.work-log-parity.finished",
    tags,
    async ({ isolatedState: state, page }, info) => {
      await setup(state, page, "tstv1-otk");
      await expect(strip(page)).toContainText("4 actions");
      await expect(strip(page)).toBeInViewport();
      await capture(state, page, info, "finished-closed");
      await openLatestWork(page);
      await expect(strip(page)).toHaveAttribute("aria-current", "true");
      await expect(panel(page).locator("[data-work-run]")).toHaveCount(4);
      await capture(state, page, info, "finished-open");

      const bash = panel(page).locator("[data-tool=bash] .otk-tool-toggle");
      await bash.click();
      await expect(bash).toHaveAttribute("aria-expanded", "true");
      await rightClick(page, bash);
      await expect(
        contextMenu(page).getByRole("menuitem", { name: "Copy command" }),
      ).toBeVisible();
      await capture(state, page, info, "open-tool-menu");
      await dismiss(page);

      await page.setViewportSize({ width: 1024, height: 900 });
      await expect(page.locator(".otk-main")).not.toHaveAttribute("inert");
      await capture(state, page, info, "narrow-inline");
      await page.setViewportSize({ width: 720, height: 900 });
      const back = page.getByRole("button", { name: "Back to conversation" });
      await expect(back).toBeVisible();
      await back.click();
      await strip(page).click();
      await expect(back).toBeFocused();
      await capture(state, page, info, "sheet");
      await back.click();
      await expect(strip(page)).toBeFocused();
      await expect(panel(page)).toHaveCount(0);
      await capture(state, page, info, "sheet-back");
    },
  );

  for (const variant of ["live", "failed", "helper"] as const) {
    test(
      `visual.work-log-parity.${variant}`,
      tags,
      async ({ isolatedState: state, page }, info) => {
        await replay(page, (message) => fixedRun(message, variant));
        await setup(state, page, "tstv1-otk");
        await expect(strip(page)).toBeInViewport();
        if (variant === "failed") {
          await expect(strip(page)).toContainText("1 failed");
          await page.getByRole("button", { name: "Show in Work log" }).click();
          const row = panel(page).locator("[data-work-run].is-selected");
          await expect(row).toContainText("Exited with code 7");
          await expect(row.locator(".otk-tool-toggle")).toHaveAttribute(
            "aria-expanded",
            "true",
          );
        } else {
          await openLatestWork(page);
          if (variant === "live") {
            await expect(strip(page)).toContainText(
              /Inspect the active directory.*8/,
            );
            await expect(
              panel(page).locator("[data-work-run]").filter({
                hasText: "running",
              }),
            ).toBeVisible();
          } else {
            const helper = panel(page).locator("[data-tool=task]");
            await expect(helper.getByRole("button", { name: "Open session" }))
              .toBeVisible();
            await helper.locator(".otk-tool-toggle").click();
            await expect(
              helper.getByRole("button", { name: /^Open helper session:/ }),
            )
              .toBeVisible();
          }
        }
        await capture(state, page, info, variant);
      },
    );
  }
});

test.describe("many calls", () => {
  test.use({ profile: "contract-messages-usage120" });
  test(
    "visual.work-log-parity.many-calls",
    tags,
    async ({ isolatedState: state, page }, info) => {
      await replay(page, (message) => message, undefined, state.directory);
      await setup(state, page, "tstv1-core");
      await expect(
        page.getByRole("button", {
          name: "Project: Work review project",
          exact: true,
        }),
      ).toBeVisible();
      const footer = page.locator(".otk-message-footer").last();
      await expect(footer).toContainText("120 model calls");
      await expect(footer).toBeInViewport();
      await capture(state, page, info, "many-calls");
    },
  );
});

test.describe("saved and reverted metadata", () => {
  test.use({ profile: "revert-native" });
  test(
    "visual.work-log-parity.saved",
    tags,
    async ({ isolatedState: state, page }, info) => {
      const session = await state.native<{ id: string }>("/session", "POST", {
        title: "Saved Work review",
      });
      await nameProject(state);
      const start = fixed.getTime() - 10_000;
      let original: string | undefined;
      const replayMessage = (message: Message): Message => {
        if (message.role === "user") original ??= message.id;
        const at =
          (message.role === "user" ? message.id : message.replyTo) === original
            ? start
            : start + 6_000;
        if (message.role === "assistant") {
          return {
            ...message,
            time: {
              created: at + 1_000,
              completed: message.time.completed === undefined
                ? undefined
                : at + 3_000,
            },
            outcomeTime: message.outcomeTime?.state === "known"
              ? { ...message.outcomeTime, at: at + 3_000 }
              : message.outcomeTime,
          };
        }
        return {
          ...message,
          time: {
            ...message.time,
            created: message.role === "user" ? at : at + 4_000,
          },
        };
      };
      await replay(page, replayMessage, start);
      await setup(state, page, session.id);
      // 2.65 captures the native turn in otk.db, not the browser's decorated
      // fixture frames. Match the exact completed source fact on both surfaces.
      const workTime = async (input: string) => {
        let workingMs: number | undefined;
        await expect.poll(async () => {
          const history = await state.product("history.messages", {
            sessionID: session.id,
          });
          const prompt = history.items.find((item) =>
            item.role === "user" && JSON.stringify(item.parts).includes(input)
          );
          if (!prompt) return undefined;
          const turn = await state.product("history.messages", {
            sessionID: session.id,
            scope: {
              messageIDs: history.items.filter((item) =>
                item.id === prompt.id ||
                (item.role === "assistant" && item.replyTo === prompt.id)
              ).map((item) => item.id),
            },
          });
          const summary = turn.turns[prompt.id]?.summary;
          if (
            summary?.state === "known" && summary.final &&
            summary.value.timing?.state === "known"
          ) workingMs = summary.value.timing.workingMs;
          return summary;
        }).toMatchObject({
          state: "known",
          final: true,
          value: { timing: { state: "known" } },
        });
        // The short scripted turn must be shown in seconds to one decimal.
        const tenths = Math.round(workingMs! / 100);
        expect(tenths).toBeGreaterThanOrEqual(0);
        expect(tenths).toBeLessThan(600);
        return `Worked for ${tenths / 10}s`;
      };
      const answer = "The saved earlier reply.";
      await state.queue([answer]);
      await prompt(page, "Keep this earlier conversation.");
      await settledNativeReply(state, session.id, answer);
      await expect(page.locator(".otk-messages")).toContainText(answer);
      // Native settlement does not mean the browser has the turn digest.
      // Let the archive acquire the same completed turn on both sides.
      const usage = page.locator(".otk-messages .otk-turn-usage > button");
      await expect(usage).toHaveAccessibleName(/^Turn usage: 1 model call/);
      const duration = page.locator(".otk-messages .otk-turn-time");
      const originalDuration = await workTime(
        "Keep this earlier conversation.",
      );
      await expect(duration).toHaveText(originalDuration);
      // Indexing may restart after a theme change. Check the live status at
      // each capture, not just once before entering the theme loop.
      const indexed = () =>
        expect(page.getByText(/^Indexing sessions:/)).toHaveCount(0);
      await page.locator(".otk-user-bubble").focus();
      await page.locator('[data-message-command="prompt.revert"]').click();
      await page.getByRole("button", { name: "Confirm revert", exact: true })
        .click();
      await expect(page.locator(".otk-revert-group")).toHaveAttribute(
        "data-phase",
        "saved",
      );
      const revert = page.getByRole("button", { name: /^Reverted from/ });
      await revert.click();
      await expect(revert).toHaveAttribute("aria-expanded", "true");
      await expect(page.locator(".otk-revert-group")).toContainText(answer);
      await capture(state, page, info, "reverted", indexed);
      await state.queue(["The replacement reply."]);
      await prompt(page, "Replacement prompt");
      await settledNativeReply(state, session.id, "The replacement reply.");
      await expect(usage).toHaveAccessibleName(/^Turn usage: 1 model call/);
      await expect(duration).toHaveText(await workTime("Replacement prompt"));
      await rightClick(page, ".otk-messages");
      await pick(page, "Saved conversation copies (1)");
      const saved = page.getByRole("region", {
        name: "Saved earlier branch",
        exact: true,
      });
      await expect(saved).toContainText(answer);
      await expect(saved.locator(".otk-turn-time")).toHaveText(
        originalDuration,
      );
      await expect(saved.locator(".otk-work-strip")).toHaveCount(0);
      await capture(state, page, info, "saved", indexed);
    },
  );
});
