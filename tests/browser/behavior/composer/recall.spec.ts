// SPDX-License-Identifier: LGPL-3.0-only
import { expectPrompt } from "../../support/prompt.ts";
import { send } from "../../pages/primary-action.ts";
import { expect, test } from "../../fixtures/evidence.ts";
import { isolatedTest } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { chips, messages, prompt, reply } from "../../pages/composer.ts";
import { settledNativeReply } from "../../pages/transcript.ts";
import { readdir, readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

/** Prompt ledger: no bare "Queued"; a waiting prompt names its reason. */
const waitingLabel = new RegExp(
  "^(Waiting in opencode's queue|Sends when the current reply finishes|" +
    "Waiting for a turn boundary to switch model or agent|" +
    "Waiting for this session's current operation to finish|" +
    "Waiting for opencode to reconnect|Waiting for an earlier prompt)",
);

const image =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const pdf = btoa("%PDF-1.4\n%%EOF\n");
// Images retain a bounded 200-character message context, never a provider body.
const recallText = "Review the image and [PDF 1] " +
  "Keep the original ordered attachments and the entire recalled draft. "
    .repeat(5);

isolatedTest.describe("recall attachment during native reconnect", () => {
  isolatedTest.use({ profile: "transport-reconnect" });
  for (const phase of ["held", "released"] as const) {
    isolatedTest(
      `composer.recalled-attachment-send-survives-native-reconnect-${phase}`,
      {
        tag: ["@composer", "@messages"],
      },
      async ({ isolatedState: state, page }) => {
        if (state.controller.info!.version === "1.19.3") {
          const { id } = await state.native<{ id: string }>(
            "/session",
            "POST",
            {
              title: "Reconnect provider setup",
            },
          );
          const answer = "The reconnect fixture provider is ready.";
          await state.queue([answer]);
          await state.native(`/session/${id}/message`, "POST", {
            model: { providerID: "fake", modelID: "scripted" },
            parts: [{ type: "text", text: "Initialize the fixture provider." }],
          });
          await settledNativeReply(state, id, answer);
        }
        const text = "Review this recalled image after reconnect.";
        const url = `data:image/png;base64,${image}`;
        await state.native("/session", "POST", {
          title: "Recall source before reconnect",
          messages: [{
            parts: [
              { type: "text", text },
              { type: "file", filename: "pixel.png", mime: "image/png", url },
            ],
          }],
        });
        const target = await state.native<{ id: string }>("/session", "POST", {
          title: "Reconnect with recalled image",
        });
        const frames = await wire(page);
        await openSession(state, page, target.id);
        await prompt(page).press("ArrowUp");
        await expectPrompt(prompt(page), text);
        await expect(chips(page)).toHaveCount(1);
        const response = "The recalled image arrived once.";
        await state.queue([response]);
        frames.hold((frame, request) =>
          frame.t === "request.result" &&
          request?.method === "history.attachments"
        );
        await send(page).click();
        const bubble = page.locator("[data-role=user]").filter({
          hasText: text,
        });
        await expect(bubble.getByText("Sending to OTK", { exact: true }))
          .toBeVisible();
        const id = await bubble.getAttribute("data-message");
        expect(id).toMatch(/^msg_/);
        await expect.poll(() =>
          frames.sent.filter(({ frame }) =>
            frame.method === "history.attachments"
          )
            .length
        ).toBe(1);
        const since = frames.received.length;
        const socket = frames.connections();
        const network = (action: "freeze" | "thaw" | "disconnect") =>
          state.controller.call("scenario", {
            lease: state.lease.lease,
            action,
          });
        if (phase === "held") await network("freeze");
        try {
          await network("disconnect");
          await expect.poll(() =>
            frames.received.slice(since).some((frame) =>
              frame.t === "harness" && frame.state === "reconnecting"
            )
          ).toBe(true);
          await expectPrompt(prompt(page), "");
          await expect(bubble).toHaveCount(1);
          await expect(bubble.getByText("Sending to OTK", { exact: true }))
            .toBeVisible();
          expect(
            frames.sent.some(({ frame }) =>
              frame.method === "session.outbox.enqueue"
            ),
          ).toBe(false);
          if (phase === "held") {
            frames.release();
            await expect(bubble.getByText(waitingLabel))
              .toBeVisible();
            expect(
              (await messages(state, target.id)).filter(({ info }) =>
                info.role === "user"
              ),
            ).toEqual([]);
            expect(
              frames.received.slice(since).some((frame) =>
                frame.t === "harness" && frame.state === "connected"
              ),
            ).toBe(false);
          }
        } finally {
          if (phase === "held") await network("thaw");
        }
        await expect.poll(() => {
          const observed = frames.received.slice(since);
          const lost = observed.findIndex((frame) =>
            frame.t === "harness" && frame.state === "reconnecting"
          );
          return lost >= 0 &&
            observed.slice(lost + 1).some((frame) =>
              frame.t === "harness" && frame.state === "connected"
            );
        }).toBe(true);
        expect(frames.connections()).toEqual(socket);
        if (phase === "released") {
          await expect(bubble.getByText("Sending to OTK", { exact: true }))
            .toBeVisible();
          expect(
            frames.sent.some(({ frame }) =>
              frame.method === "session.outbox.enqueue"
            ),
          ).toBe(false);
          frames.release();
        }
        await reply(state, page, target.id, response);
        const native = (await messages(state, target.id)).filter(({ info }) =>
          info.role === "user"
        );
        expect(native.map(({ info }) => info.id)).toEqual([id]);
        expect(
          native[0].parts.filter((part) => part.type === "file").map((part) =>
            part.url
          ),
        ).toEqual([url]);
      },
    );
  }
});

/** Rows of otk.db holding any of `contents`: those in the held transcript
 * window, by session, and any found in another table or column. */
function heldContent(path: string, contents: readonly string[]) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows: { session: string; content: string }[] = [];
    const elsewhere: string[] = [];
    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'",
    ).all() as { name: string }[];
    for (const { name } of tables) {
      const columns = db.prepare(`PRAGMA table_info("${name}")`).all() as {
        name: string;
      }[];
      for (const column of columns) {
        for (const content of contents) {
          const found = db.prepare(
            `SELECT ${
              name === "held_transcript_messages" ? "session_id" : "''"
            } AS session
             FROM "${name}" WHERE instr(CAST("${column.name}" AS TEXT), ?) > 0`,
          ).all(content) as { session: string }[];
          if (!found.length) continue;
          if (name === "held_transcript_messages" && column.name === "body") {
            rows.push(...found.map(({ session }) => ({ session, content })));
          } else elsewhere.push(`${name}.${column.name}`);
        }
      }
    }
    return { rows, elsewhere };
  } finally {
    db.close();
  }
}

test(
  "composer.cold-recall-image-pdf-exact-ordered-bytes",
  { tag: "@composer" },
  async ({ state, page }) => {
    await state.native<{ id: string }>("/session", "POST", {
      title: "Provider recall source",
      messages: [{
        parts: [
          { type: "text", text: recallText },
          {
            type: "file",
            filename: "pixel.png",
            mime: "image/png",
            url: `data:image/png;base64,${image}`,
          },
          {
            type: "file",
            filename: "report.pdf",
            mime: "application/pdf",
            url: `data:application/pdf;base64,${pdf}`,
          },
        ],
      }],
    });
    const target = await state.native<{ id: string }>("/session", "POST", {
      title: "Recalled attachments",
    });
    const frames = await wire(page);
    await openSession(state, page, target.id);
    await prompt(page).press("ArrowUp");
    await expect(chips(page)).toHaveCount(2);
    await expectPrompt(prompt(page), recallText);
    expect(
      frames.sent.filter(({ frame }) => frame.method === "history.attachments"),
    ).toHaveLength(0);
    await state.queue(["Recalled files received."]);
    frames.hold((frame, request) =>
      frame.t === "request.result" && request?.method === "history.attachments"
    );
    await send(page).click();
    // D116/D117 and the recalled-attachment exception to addendum 7: the
    // unresolved read holds only the Sending bubble, never a composer copy.
    const pending = page.locator("[data-role=user]").filter({
      hasText: recallText.trim(),
    });
    await expect(pending.getByText("Sending to OTK", { exact: true }))
      .toBeVisible();
    await expectPrompt(prompt(page), "");
    expect(
      frames.sent.some(({ frame }) =>
        frame.method === "session.outbox.enqueue"
      ),
    ).toBe(false);
    const pendingID = await pending.getAttribute("data-message");
    expect(
      await page.evaluate(
        (id) =>
          Object.entries(sessionStorage).some(([key, value]) =>
            key.includes('/input/["prompts",') &&
            value.includes(JSON.stringify(["value", id])) &&
            value.includes(JSON.stringify(["value", "sending"]))
          ),
        pendingID,
      ),
    ).toBe(true);
    frames.release();
    await expect.poll(async () =>
      (await messages(state, target.id)).flatMap((row) => row.parts).filter(
        (p) => p.type === "file",
      ).map((p) => [p.filename, p.mime, p.url])
    ).toEqual([
      ["pixel.png", "image/png", `data:image/png;base64,${image}`],
      ["report.pdf", "application/pdf", `data:application/pdf;base64,${pdf}`],
    ]);
    await reply(state, page, target.id, "Recalled files received.");
    const batches = frames.sent.filter(({ frame }) =>
      frame.method === "history.attachments"
    );
    expect(batches).toHaveLength(1);
    expect(batches[0].frame.params!.refs).toHaveLength(2);
    await expect(chips(page)).toHaveCount(0);
    await expectPrompt(prompt(page), "");
    const storage = state.controller.info!.statePath;
    expect(storage, "fixture must publish its actual state directory")
      .toBeTruthy();
    // D122 and the prompt-ledger plan: OTK durably holds the session window
    // and owns each prompt from Send. Provider content may live only in its
    // owning tables, once per session, and leaves with a deleted session.
    const contents = [image, pdf, recallText];
    const ownsTarget = (session: string) => session.endsWith(target.id);
    const owned = () => heldContent(`${storage}/otk.db`, contents);
    const held = owned();
    expect(held.elsewhere, "content outside its owning tables").toEqual([]);
    // The window keeps what it presents, not every attachment's bytes, and
    // each content at most once per session.
    expect(
      held.rows.filter((row) => ownsTarget(row.session)).length,
      "the target's held window holds the sent prompt",
    ).toBeGreaterThan(0);
    for (const content of contents) {
      const rows = held.rows.filter((row) => row.content === content);
      expect(
        new Set(rows.map((row) => row.session)).size,
        "never duplicated within a session",
      ).toBe(rows.length);
    }
    for (const name of ["digest.db", "digest.db-wal"]) {
      try {
        const persisted = await readFile(`${storage}/${name}`, "utf8");
        for (const content of contents) {
          expect(persisted, `${name} retained provider content`).not.toContain(
            content,
          );
        }
      } catch (error) {
        if (
          !name.endsWith("-wal") ||
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        ) throw error;
      }
    }
    // A started prompt's ledger input is released.
    for (
      const file of await readdir(`${storage}/prompt-outbox`).catch(() => [])
    ) {
      const persisted = await readFile(
        `${storage}/prompt-outbox/${file}`,
        "utf8",
      );
      for (const content of contents) {
        expect(persisted, "ledger retained started input").not.toContain(
          content,
        );
      }
    }
    // The Session Directory fences a deleted session's held content.
    await state.native(`/session/${target.id}`, "DELETE");
    await expect.poll(() =>
      owned().rows.filter((row) => ownsTarget(row.session)).length
    ).toBe(0);
    expect(owned().elsewhere).toEqual([]);
  },
);

test("composer.deleted-recall-rejects-with-complete-draft-and-no-send", {
  tag: "@composer",
}, async ({ state, page }) => {
  const source = await state.native<{ id: string }>("/session", "POST", {
    title: "Deleted recall source",
    messages: [{
      parts: [
        { type: "text", text: "Keep this recalled draft" },
        {
          type: "file",
          filename: "pixel.png",
          mime: "image/png",
          url: `data:image/png;base64,${image}`,
        },
      ],
    }],
  });
  const target = await state.native<{ id: string }>("/session", "POST", {
    title: "Keep recalled draft",
  });
  const frames = await wire(page);
  await openSession(state, page, target.id);
  await expect(page.locator(".otk-session-view.is-empty")).toBeVisible();
  await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
  await prompt(page).press("ArrowUp");
  await expectPrompt(prompt(page), "Keep this recalled draft");
  await expect(chips(page)).toHaveCount(1);
  await state.native(`/session/${source.id}`, "DELETE");
  await send(page).click();
  // D116/addendum 7 attachment exception: a failed read leaves an editable
  // Not sent bubble, not a duplicate draft or a native dispatch.
  const failed = page.locator("[data-role=user]").filter({
    hasText: "Keep this recalled draft",
  });
  await expect(failed.getByText(/Not sent: Attachment unavailable/))
    .toBeVisible();
  await expectPrompt(prompt(page), "");
  await failed.getByRole("button", { name: "More actions", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(failed).toHaveCount(0);
  await expectPrompt(prompt(page), "Keep this recalled draft");
  await expect(chips(page)).toHaveCount(1);
  expect(
    frames.sent.filter(({ frame }) =>
      frame.method === "session.outbox.enqueue"
    ),
  )
    .toHaveLength(0);
  expect((await state.observe<{ requests: unknown[] }>()).requests)
    .toHaveLength(0);
  const request = frames.sent.find(({ frame }) =>
    frame.method === "history.attachments"
  )!.frame;
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "request.result" && frame.ref?.key === request.ref!.key &&
      (frame.outcome as { ok: boolean }).ok === false
    )
  ).toBe(true);
});

test("composer.definitive-recall-rejection-is-one-visible-failure", {
  tag: "@composer",
}, async ({ state, page }) => {
  const target = await state.native<{ id: string }>("/session", "POST", {
    title: "Unavailable recall",
  });
  const frames = await wire(
    page,
    (frame) =>
      frame.method === "history.list"
        ? { ...frame, method: "fixture.history.unavailable" }
        : frame,
  );
  await openSession(state, page, target.id);
  await expect(page.locator(".otk-session-view.is-empty")).toBeVisible();
  await expect(page.locator(".otk-composer-notice")).toHaveCount(0);
  await prompt(page).press("ArrowUp");
  await expect(page.locator(".otk-toast")).toHaveCount(
    1,
  );
  await expect(page.locator(".otk-toast"))
    .toContainText("Unknown method: fixture.history.unavailable");
  await expectPrompt(prompt(page), "");
  await expect(chips(page)).toHaveCount(0);
  expect(frames.sent.filter(({ frame }) => frame.method === "history.list"))
    .toHaveLength(1);
  const request = frames.sent.find(({ frame }) =>
    frame.method === "history.list"
  )!.frame;
  await expect.poll(() =>
    frames.received.some((frame) =>
      frame.t === "request.rejected" && frame.ref?.key === request.ref!.key
    )
  ).toBe(true);
});

test("composer.recalled-caret-accepts-next-native-key-before-paint", {
  tag: "@composer",
}, async ({ state, page }) => {
  await state.native<{ id: string }>("/session", "POST", {
    title: "Caret source",
    messages: ["older caret prompt", "newer caret prompt"].map((text) => ({
      parts: [{ type: "text", text }],
    })),
  });
  const target = await state.native<{ id: string }>("/session", "POST", {
    title: "Caret recall",
  });
  await openSession(state, page, target.id);
  await prompt(page).focus();
  await expect(prompt(page)).toBeFocused();
  await page.evaluate(() => {
    const saved = requestAnimationFrame;
    Object.assign(globalThis, {
      restoreComposerRaf: () => {
        globalThis.requestAnimationFrame = saved;
      },
    });
    globalThis.requestAnimationFrame = () => 1;
  });
  try {
    await page.keyboard.press("ArrowUp");
    await expectPrompt(prompt(page), "newer caret prompt");
    await page.keyboard.press("ArrowUp");
    await expectPrompt(prompt(page), "older caret prompt");
  } finally {
    await page.evaluate(() =>
      (globalThis as unknown as { restoreComposerRaf(): void })
        .restoreComposerRaf()
    );
  }
});
