// SPDX-License-Identifier: LGPL-3.0-only
import { mkdir, symlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import type { ProjectOrderFrame } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import type { TestState } from "../../fixtures/test-state.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { prompt } from "../../pages/attention.ts";
import { revealAcquired, settledNativeReply } from "../../pages/transcript.ts";
import {
  ending,
  openImages,
  revealImage,
  samplePng,
  samples,
  showReply,
} from "../../pages/inline-images.ts";

test.use({ profile: "messages-private-home" });
const route = "**/api/inline-image?*";
const images = (page: Page) => page.locator(".otk-inline-image img");
const first = (page: Page) =>
  page.getByRole("button", { name: "Open image: Cabinet mockup" });

async function showGallery(state: TestState, page: Page) {
  const f = await openImages(state, page);
  await showReply(state, page, f.reply);
  // Local previews replace their placeholders after streaming. Join the
  // whole gallery before measuring Cabinet so sibling previews cannot shift it.
  await settledNativeReply(state, f.id, f.reply);
  await expect(images(page)).toHaveCount(samples.length);
  return await revealImage(page, samples[0].alt);
}

test(
  "messages.file-path-preview-allowed-folders",
  { tag: "@messages" },
  async ({ isolatedState: state, page, context }) => {
    await openImages(state, page);
    const allowed = `Documents/${basename(state.directory)}/allowed.png`;
    const png = samplePng(40, 20, 0).toString("base64");
    const notesText = "Outside note line 1\nOutside note line 2\n";
    const { home } = await state.controller.call<{ home: string }>(
      "writeHomeFiles",
      {
        lease: state.lease.lease,
        files: {
          [allowed]: png,
          "Downloads/blocked.png": png,
          "Downloads/notes.md": Buffer.from(notesText, "utf8").toString(
            "base64",
          ),
        },
      },
    );
    await symlink(
      join(home, "Downloads/blocked.png"),
      join(state.directory, "outbound-link.png"),
    );
    await showReply(
      state,
      page,
      [
        `[Allowed image](~/${allowed})`,
        `[Outside image](~/Downloads/blocked.png)`,
        `[Outside notes](~/Downloads/notes.md)`,
        `[Outbound link](outbound-link.png)`,
        `![Outbound pic](outbound-link.png)`,
      ].join("\n\n"),
    );

    // 1. Allowed image opens preview dialog directly.
    await page.getByRole("button", { name: "Allowed image", exact: true })
      .click();
    const allowedDialog = page.getByRole("dialog", { name: "allowed.png" });
    await expect(allowedDialog.getByRole("img")).toHaveJSProperty(
      "naturalWidth",
      40,
    );
    await page.keyboard.press("Escape");
    await expect(allowedDialog).toBeHidden();

    // 2. Grantable outside PathLinks expose honest grantable tooltip.
    const outsideImage = page.getByRole("button", {
      name: "Outside image",
      exact: true,
    });
    const outsideNotes = page.getByRole("button", {
      name: "Outside notes",
      exact: true,
    });
    await expect(outsideImage).toHaveAccessibleDescription(
      /^File - outside allowed folders; show actions to allow its folder for /,
    );
    await expect(outsideNotes).toHaveAccessibleDescription(
      /^File - outside allowed folders; show actions to allow its folder for /,
    );

    // 3. Ungrantable outbound symlink PathLink and InlineImage show honest outside UI with zero Allow folder actions.
    const outboundLink = page.getByRole("button", {
      name: "Outbound link",
      exact: true,
    });
    await expect(outboundLink).toHaveAccessibleDescription(
      /^File - outside allowed folders; show actions for /,
    );
    await outboundLink.click();
    const menu = page.getByRole("menu", { name: "Context menu" });
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: "Open preview", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: "Open in new tab", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: /^Allow folder:/ }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await expect(
      page.getByRole("img", { name: "Outbound pic: Outside allowed folders" }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Allow folder for Outbound pic" }),
    ).toHaveCount(0);

    // 4. Grantable outside PathLink opens Context menu with 4 Allow folder scopes and no broken preview/tab items.
    await outsideNotes.click();
    await expect(menu).toBeVisible();
    await expect(page.getByText("Open preview failed")).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: "Open preview", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", { name: "Open in new tab", exact: true }),
    ).toHaveCount(0);
    await expect(
      menu.getByRole("menuitem", {
        name: "Allow folder: This session",
        exact: true,
      }),
    ).toBeEnabled();
    await expect(
      menu.getByRole("menuitem", {
        name: "Allow folder: This project",
        exact: true,
      }),
    ).toBeEnabled();
    await expect(
      menu.getByRole("menuitem", {
        name: "Allow folder: This program",
        exact: true,
      }),
    ).toBeDisabled();
    await expect(
      menu.getByRole("menuitem", {
        name: "Allow folder: All sessions",
        exact: true,
      }),
    ).toBeEnabled();

    // 5. Granting "This session" closes menu and unlocks preview + Open in new tab live without reload.
    await menu.getByRole("menuitem", {
      name: "Allow folder: This session",
      exact: true,
    }).click();
    await expect(menu).toBeHidden();

    await expect(outsideNotes).toHaveAccessibleDescription(
      /^File - open its preview at the referenced line when available\./,
    );
    await expect(outsideImage).toHaveAccessibleDescription(
      /^File - open its preview at the referenced line when available\./,
    );

    await outsideNotes.click();
    const notesDialog = page.getByRole("dialog", { name: "notes.md" });
    await expect(notesDialog).toBeVisible();
    await expect(notesDialog.locator("code")).toContainText(
      "Outside note line 1",
    );
    await page.keyboard.press("Escape");
    await expect(notesDialog).toBeHidden();

    await outsideNotes.click({ button: "right" });
    await expect(menu).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: /^Allow folder:/ }),
    ).toHaveCount(0);
    const openedTab = context.waitForEvent("page");
    const tabResponse = context.waitForEvent("response", {
      predicate: (response) => {
        const url = new URL(response.url());
        return url.pathname.endsWith("/api/local-file") &&
          url.searchParams.get("path") === "~/Downloads/notes.md";
      },
    });
    await menu.getByRole("menuitem", { name: "Open in new tab", exact: true })
      .click();
    const tab = await openedTab;
    try {
      const served = await tabResponse;
      expect(served.status()).toBe(200);
      await expect(tab.locator("body")).toContainText("Outside note line 1");
    } finally {
      await tab.close();
    }

    await outsideImage.click();
    const outsideImgDialog = page.getByRole("dialog", { name: "blocked.png" });
    await expect(outsideImgDialog.getByRole("img")).toHaveJSProperty(
      "naturalWidth",
      40,
    );
    await page.keyboard.press("Escape");
    await expect(outsideImgDialog).toBeHidden();
  },
);

test(
  "messages.inline-image-renders-local",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    await showReply(state, page, f.reply);
    await expect(images(page)).toHaveCount(3);
    for (const image of samples) {
      const locator = await revealImage(page, image.alt);
      await expect(locator).toHaveAttribute("alt", image.alt);
      await expect(locator).toHaveJSProperty("naturalWidth", image.width);
      await expect(locator).toHaveJSProperty("naturalHeight", image.height);
      const box = await locator.boundingBox();
      expect(box!.width).toBeLessThanOrEqual(Math.min(560, image.width));
      expect(Math.abs(box!.width / box!.height - image.width / image.height))
        .toBeLessThan(.01);
    }
  },
);

test(
  "messages.inline-image-no-layout-jump",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => release = resolve);
    let count = 0;
    await page.route(route, async (request) => {
      count++;
      await held;
      await request.continue();
    });
    try {
      await showReply(state, page, f.reply);
      await expect(images(page)).toHaveCount(3);
      for (const image of samples) await revealImage(page, image.alt);
      const marker = page.getByText(ending, { exact: true });
      await marker.scrollIntoViewIfNeeded();
      await expect.poll(() => count).toBe(3);
      const before = await marker.boundingBox();
      release();
      for (const [index, image] of samples.entries()) {
        await expect(images(page).nth(index)).toHaveJSProperty(
          "naturalWidth",
          image.width,
        );
      }
      const after = await marker.boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThanOrEqual(.5);
    } finally {
      release();
    }
  },
);

test(
  "messages.inline-image-zoom",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    await showGallery(state, page);
    await first(page).click();
    const dialog = page.getByRole("dialog", { name: "a.png" });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator("img")).toHaveJSProperty("naturalWidth", 320);
    await expect(dialog.getByText(/PNG image .*320 x 200/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Copy path" }))
      .toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Open in new tab", exact: true }),
    ).toHaveCount(1);
    await expect(
      dialog.getByRole("button", { name: "Open folder in terminal" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(first(page)).toBeFocused();
    await page.getByRole("button", { name: "Open image: Slab mockup" }).press(
      "Enter",
    );
    await expect(page.getByRole("dialog", { name: "b.png" })).toBeVisible();
  },
);

test("messages.image-preview-frame-centers-and-light-dismisses", {
  tag: "@messages",
}, async ({ isolatedState: state, page }) => {
  await showGallery(state, page);
  const dialog = page.getByRole("dialog", { name: "a.png" });
  for (const dismiss of ["outside", "escape", "close"]) {
    await first(page).click();
    await expect(dialog.getByRole("img")).toHaveJSProperty("naturalWidth", 320);
    const frame = dialog.locator(".otk-surface.is-dialog");
    const box = (await frame.boundingBox())!;
    const app = (await page.locator(".otk-app").boundingBox())!;
    expect(Math.abs(box.x + box.width / 2 - app.x - app.width / 2))
      .toBeLessThan(.5);
    expect(Math.abs(box.y + box.height / 2 - app.y - app.height / 2))
      .toBeLessThan(.5);
    if (dismiss === "outside") await page.mouse.click(app.x + 1, app.y + 1);
    else if (dismiss === "escape") await page.keyboard.press("Escape");
    else {await dialog.getByRole("button", { name: "Close a.png", exact: true })
        .click();}
    await expect(dialog).toBeHidden();
    await expect(first(page)).toBeFocused();
  }
});

test(
  "messages.image-preview-retries-the-inline-source",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    const requests: string[] = [];
    let release!: () => void;
    const response = new Promise<void>((resolve) => release = resolve);
    let rejectSource = true;
    await page.route(
      (url) =>
        url.pathname.endsWith("/inline-image") &&
        url.searchParams.get("path")?.endsWith("a.png") === true,
      async (route) => {
        requests.push(route.request().url());
        await response;
        if (rejectSource) await route.abort("failed");
        else await route.continue();
      },
    );
    try {
      await showReply(state, page, f.reply);
      await first(page).click();
      const dialog = page.getByRole("dialog", { name: "a.png" });
      await expect(dialog.getByText("Loading image...", { exact: true }))
        .toBeVisible();
      await expect.poll(() => requests.length).toBeGreaterThan(0);
      release();
      await expect(dialog.getByText("Image unavailable", { exact: true }))
        .toBeVisible();
      await expect(page.getByText("Image unavailable", { exact: true }))
        .toHaveCount(2);
      rejectSource = false;
      await dialog.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(dialog.getByRole("img", { name: "a.png" }))
        .toHaveJSProperty("naturalWidth", 320);
      await expect(dialog.getByText("Image unavailable")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(first(page).locator("img")).toHaveJSProperty(
        "naturalWidth",
        320,
      );
      expect(new Set(requests).size).toBe(1);
    } finally {
      release();
    }
  },
);

test(
  "messages.inline-image-outside-reason",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    await showReply(state, page, f.reasons);
    await expect(
      page.getByRole("img", { name: "Shared mockup: Outside allowed folders" }),
    ).toBeVisible();
    await expect(page.getByText("~/Downloads/outside.png", { exact: true }))
      .toBeVisible();
    await expect(images(page)).toHaveCount(0);
  },
);

test(
  "messages.inline-image-never-html",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    const responses: string[] = [];
    page.on("response", (response) => {
      if (/\/api\/inline-image\?|\.png$/.test(response.url())) {
        responses.push(response.headers()["content-type"]);
      }
    });
    await showReply(state, page, f.reply + "\n\n" + f.reasons);
    await expect(images(page)).toHaveCount(3);
    await expect(await revealImage(page, samples[0].alt)).toHaveJSProperty(
      "naturalWidth",
      320,
    );
    await revealAcquired(
      page,
      '.otk-inline-image-label[aria-label="Shared mockup: Outside allowed folders"]',
    );
    await expect(
      page.getByRole("img", { name: "Shared mockup: Outside allowed folders" }),
    ).toBeVisible();
    expect(responses).toContain("image/png");
    expect(responses.every((value) => !value.startsWith("text/html")))
      .toBeTruthy();
    const denied = await page.request.get(`${state.url}/api/inline-image`, {
      params: { session: f.id, path: "~/Downloads/outside.png" },
    });
    expect(denied.status()).toBe(403);
    expect(await denied.json()).toEqual({ code: "image-outside" });
  },
);

test(
  "messages.inline-image-menu",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const image = await showGallery(state, page);
    await image.click({ button: "right" });
    for (
      const name of [
        "Open preview",
        "Open in new tab",
        "Copy path",
        "Open folder in terminal",
        "Copy reply",
      ]
    ) {
      await expect(page.getByRole("menuitem", { name, exact: true }))
        .toBeVisible();
    }
    await expect(page.getByRole("menuitem", { name: "Copy image address" }))
      .toHaveCount(0);
    await expect(
      page.getByRole("menuitem", { name: /(Send to|Run in) terminal/ }),
    )
      .toHaveCount(0);
    for (const name of ["Rename", "Delete", "Archive", "Close session"]) {
      await expect(page.getByRole("menuitem", { name, exact: true }))
        .toHaveCount(0);
    }
  },
);
test("messages.sent-image-uses-stored-bytes-after-reload-and-in-second-tab", {
  tag: "@messages",
}, async ({ isolatedState: state, page }) => {
  const name = "sent-from-downloads.png";
  // Match the reported size class: the bytes cross a publication fragment.
  const png = samplePng(600, 344, 1, "x".repeat(68_000));
  const { home } = await state.controller.call<{ home: string }>(
    "writeHomeFiles",
    {
      lease: state.lease.lease,
      files: { [`Downloads/${name}`]: png.toString("base64") },
    },
  );
  const { id } = await state.native<{ id: string }>("/session", "POST", {
    title: "Sent attachment bytes",
  });
  await openSession(state, page, id);
  const text = "Inspect the screenshot from Downloads";
  await state.queue(["Screenshot received"]);
  await page.locator('input[type="file"][aria-label="Attachments"]')
    .setInputFiles(`${home}/Downloads/${name}`);
  await prompt(page, text);
  await expect(page.getByText("Screenshot received", { exact: true }))
    .toBeVisible();

  const messages = await state.product("session.messages", { sessionID: id });
  if (!("items" in messages)) {
    throw new Error("Transcript read was superseded");
  }
  const { items } = messages;
  const attached = items.filter((message) => message.role === "user")
    .flatMap((message) => message.parts).find((part) => part.kind === "file");
  expect(attached?.picture?.partID).toBe("file:0");
  expect(attached?.path).toBeUndefined();
  const endpoint = new URL("/api/inline-image", state.url);
  endpoint.search = new URLSearchParams({
    session: id,
    message: attached!.picture!.messageID,
    part: "file:0",
  }).toString();
  const response = await page.request.get(endpoint.href);
  const status = response.status();
  expect(status, status === 200 ? "Image route" : await response.text()).toBe(
    200,
  );
  expect(await response.body()).toEqual(png);

  const expectSent = async (view: Page) => {
    const bubble = view.getByRole("region", {
      name: "Transcript",
      exact: true,
    });
    await expect(bubble.getByRole("img", { name, exact: true }))
      .toHaveJSProperty("naturalWidth", 600);
    await expect(bubble.getByText("Image unavailable", { exact: true }))
      .toHaveCount(0);
  };
  await expectSent(page);
  await page.reload();
  await expectSent(page);
  const second = await page.context().newPage();
  try {
    await second.goto(page.url());
    await expectSent(second);
  } finally {
    await second.close();
  }
  if (id.startsWith("opcv2-")) {
    const { gate } = await state.queue(["Held reply"], "held");
    try {
      await state.native(`/session/${id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Keep the provider busy" }],
      });
      await expect.poll(async () =>
        (await state.observe<{ active: number }>()).active
      )
        .toBe(1);
      await state.queue(["Queued image received"]);
      const queuedName = "queued-screenshot.png";
      await state.native(`/session/${id}/prompt_async`, "POST", {
        parts: [{ type: "text", text: "Inspect the queued screenshot" }, {
          type: "file",
          filename: queuedName,
          url: `data:image/png;base64,${png.toString("base64")}`,
        }],
      });
      let queuedID = "";
      await expect.poll(async () => {
        const rows = await state.native<{ id: string; type: string }[]>(
          `/session/${id}/inbox`,
        );
        return queuedID = rows.find((row) => row.type === "user")?.id ?? "";
      }).not.toBe("");
      endpoint.searchParams.set("message", queuedID);
      const queued = await page.request.get(endpoint.href);
      expect(
        queued.status(),
        "The exact attachment is readable before native promotion",
      )
        .toBe(200);
      expect(await queued.body()).toEqual(png);
      const queuedPicture = (view: Page) =>
        view.getByRole("img", { name: queuedName });
      await expect(queuedPicture(page)).toHaveJSProperty("naturalWidth", 600);
      await page.reload();
      await expect(queuedPicture(page)).toHaveJSProperty("naturalWidth", 600);
      const queuedTab = await page.context().newPage();
      try {
        await queuedTab.goto(page.url());
        await expect(queuedPicture(queuedTab)).toHaveJSProperty(
          "naturalWidth",
          600,
        );
      } finally {
        await queuedTab.close();
      }
    } finally {
      await state.release(gate);
    }
    await settledNativeReply(state, id, "Queued image received");
    expect(await (await page.request.get(endpoint.href)).body()).toEqual(png);
  }
});

test(
  "messages.inline-image-allow-folder-session",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const f = await openImages(state, page);
    await showReply(state, page, f.reasons);
    await expect(
      page.getByRole("img", { name: "Shared mockup: Outside allowed folders" }),
    ).toBeVisible();
    await expect(
      page.getByRole("img", { name: "Beam revision: Not found" }),
    ).toBeVisible();
    await expect(
      page.getByRole("img", { name: "Notes: Not an image" }),
    ).toBeVisible();

    // Only the "outside" card shows the Allow folder menu trigger.
    const allowTriggers = page.getByRole("button", {
      name: /^Allow folder for /,
    });
    await expect(allowTriggers).toHaveCount(1);
    const trigger = page.getByRole("button", {
      name: "Allow folder for Shared mockup",
    });
    await trigger.click();

    const menu = page.getByRole("menu", { name: "Allow folder" });
    await expect(menu).toBeVisible();
    await expect(menu.getByText("~/Downloads", { exact: true })).toBeVisible();
    await expect(
      menu.getByRole("menuitem", { name: "This session", exact: true }),
    ).toBeEnabled();
    await expect(
      menu.getByRole("menuitem", { name: "This project", exact: true }),
    ).toBeEnabled();
    await expect(
      menu.getByRole("menuitem", { name: "This program", exact: true }),
    ).toBeDisabled();
    await expect(
      menu.getByRole("menuitem", { name: "All sessions", exact: true }),
    ).toBeEnabled();

    // Choosing "This session" immediately renders the image without reload.
    await menu.getByRole("menuitem", { name: "This session", exact: true })
      .click();
    const rendered = await revealImage(page, "Shared mockup");
    await expect(rendered).toHaveJSProperty("naturalWidth", 320);

    // Persists across reload and supports zoom + Open in new tab + local-file route.
    await page.reload();
    const afterReload = await revealImage(page, "Shared mockup");
    await expect(afterReload).toHaveJSProperty("naturalWidth", 320);
    await page.getByRole("button", { name: "Open image: Shared mockup" })
      .click();
    const dialog = page.getByRole("dialog", { name: "outside.png" });
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Open in new tab", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    const localFile = await page.request.get(`${state.url}/api/local-file`, {
      params: { session: f.id, path: "~/Downloads/outside.png" },
    });
    expect(localFile.status()).toBe(200);
    expect(localFile.headers()["content-type"]).toBe("image/png");

    // Another session in the same project stays blocked for a session-scoped grant.
    const sibling = await state.native<{ id: string }>("/session", "POST", {
      title: "Sibling blocked session",
    });
    await openSession(state, page, sibling.id);
    await showReply(state, page, "![Shared mockup](~/Downloads/outside.png)");
    await expect(
      page.getByRole("img", { name: "Shared mockup: Outside allowed folders" }),
    ).toBeVisible();
  },
);

test(
  "messages.inline-image-allow-folder-scopes",
  { tag: "@messages" },
  async ({ isolatedState: state, page }) => {
    const parent = join(dirname(state.directory), "allow-folder-scopes");
    const siblingDir = join(parent, "peer-in-program");
    const unrelatedDir = join(parent, "unrelated-project");
    await mkdir(siblingDir, { recursive: true });
    await mkdir(unrelatedDir, { recursive: true });

    const png = samplePng(120, 80, 0).toString("base64");
    await state.controller.call("writeHomeFiles", {
      lease: state.lease.lease,
      files: {
        "ScopeProject/proj.png": png,
        "ScopeProgram/prog.png": png,
        "ScopeAll/global.png": png,
      },
    });

    await state.product("projects.add", { directory: state.directory });
    await state.product("projects.add", { directory: siblingDir });
    await state.product("projects.add", { directory: unrelatedDir });

    const stream = await wire(page);
    const primarySession = await state.product("session.create", {
      directory: state.directory,
      title: "Scope primary",
    });
    await openSession(state, page, primarySession.id);

    const orderFrame = () =>
      stream.received.filter((frame) => frame.t === "projects.order").at(-1) as
        | ProjectOrderFrame
        | undefined;
    await expect.poll(() => {
      const dirs = new Set(
        orderFrame()?.projects.flatMap((row) => row.directories) ?? [],
      );
      return dirs.has(state.directory) && dirs.has(siblingDir) &&
        dirs.has(unrelatedDir);
    }).toBe(true);

    const projectIdFor = (dir: string) =>
      orderFrame()!.projects.find((row) => row.directories.includes(dir))!.id;
    await state.product("programs.create", {
      name: "Studio",
      projects: [projectIdFor(state.directory), projectIdFor(siblingDir)],
    });

    await showReply(
      state,
      page,
      [
        "![Project scoped](~/ScopeProject/proj.png)",
        "![Program scoped](~/ScopeProgram/prog.png)",
        "![All scoped](~/ScopeAll/global.png)",
      ].join("\n\n"),
    );

    const grantFromMenu = async (alt: string, label: string) => {
      await page.getByRole("button", { name: `Allow folder for ${alt}` })
        .click();
      const menu = page.getByRole("menu", { name: "Allow folder" });
      await expect(menu).toBeVisible();
      await expect(
        menu.getByRole("menuitem", { name: "This program", exact: true }),
      ).toBeEnabled();
      await menu.getByRole("menuitem", { name: label, exact: true }).click();
      await expect(await revealImage(page, alt)).toHaveJSProperty(
        "naturalWidth",
        120,
      );
    };

    await grantFromMenu("Project scoped", "This project");
    await grantFromMenu("Program scoped", "This program");
    await grantFromMenu("All scoped", "All sessions");

    // Another session in the same project sees project-scoped image immediately.
    const sameProjectSession = await state.product("session.create", {
      directory: state.directory,
      title: "Same project check",
    });
    await openSession(state, page, sameProjectSession.id);
    await showReply(state, page, "![Project scoped](~/ScopeProject/proj.png)");
    await expect(await revealImage(page, "Project scoped")).toHaveJSProperty(
      "naturalWidth",
      120,
    );

    // Sibling project in same program sees program-scoped image, NOT project-scoped.
    const siblingSession = await state.product("session.create", {
      directory: siblingDir,
      title: "Program sibling check",
    });
    await openSession(state, page, siblingSession.id);
    await showReply(
      state,
      page,
      [
        "![Project scoped](~/ScopeProject/proj.png)",
        "![Program scoped](~/ScopeProgram/prog.png)",
      ].join("\n\n"),
    );
    await expect(await revealImage(page, "Program scoped")).toHaveJSProperty(
      "naturalWidth",
      120,
    );
    await expect(
      page.getByRole("img", {
        name: "Project scoped: Outside allowed folders",
      }),
    ).toBeVisible();

    // Unrelated project outside program sees all-scoped image, NOT program-scoped.
    const unrelatedSession = await state.product("session.create", {
      directory: unrelatedDir,
      title: "Unrelated project check",
    });
    await openSession(state, page, unrelatedSession.id);
    await showReply(
      state,
      page,
      [
        "![Program scoped](~/ScopeProgram/prog.png)",
        "![All scoped](~/ScopeAll/global.png)",
      ].join("\n\n"),
    );
    await expect(await revealImage(page, "All scoped")).toHaveJSProperty(
      "naturalWidth",
      120,
    );
    await expect(
      page.getByRole("img", {
        name: "Program scoped: Outside allowed folders",
      }),
    ).toBeVisible();
  },
);
