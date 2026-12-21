// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import type { RagDocument, RagHit, RagStatus } from "@otk/protocol";
import { expect } from "../../fixtures/evidence.ts";
import { isolatedTest as test } from "../../fixtures/isolated.ts";
import { openSession, wire } from "../../fixtures/wire.ts";
import { seed } from "../../pages/attention.ts";

test.use({ profile: "sessions-tasks" });

const available: RagStatus = {
  state: "available",
  capabilities: {
    sessions: true,
    notes: true,
    documents: true,
    logs: true,
    projectScope: false,
    ask: true,
  },
};
const note: RagHit = {
  id: "note",
  ref: "fixture-note",
  kind: "note",
  title: "Fixture note",
  snippet: "<em>Literal text</em>",
  sourceLabel: "Notes",
  location: "Notes/sample.md",
};

async function fixtureWire(page: Page) {
  const frames = await wire(page);
  frames.hold((frame, request) =>
    frame.t === "request.result" &&
    (request?.method === "rag.status" || request?.method === "rag.search" ||
      request?.method === "rag.read" || request?.method === "rag.ask")
  );
  return async function reply(
    method: "rag.status" | "rag.search" | "rag.read" | "rag.ask",
    result: unknown,
    failure = false,
  ) {
    await expect.poll(() => frames.held[0]?.request?.method).toBe(method);
    const { frame, request } = frames.held.shift()!;
    frames.fault({
      ...frame,
      outcome: failure
        ? {
          ok: false,
          error: {
            code: "rag.unavailable",
            diagnosticID: "fixture-index-offline",
            diagnosticSource: "server",
            retry: "new-intent",
            facts: { reason: "The knowledge index is unavailable." },
          },
        }
        : { ok: true, result },
    });
    return request?.params;
  };
}

async function openKnowledge(page: Page) {
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Commands", exact: true });
  await palette.getByLabel("Find a command").fill(
    "Search sessions & knowledge",
  );
  await palette.getByRole("button", { name: /Search sessions & knowledge/ })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "Search sessions & knowledge",
    exact: true,
  });
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  return dialog;
}

test("rag.sidebar-search-focuses-its-field-and-ctrl-k-opens-commands", {
  tag: ["@rag", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  await page.goto(state.url);
  const sidebarSearch = page.locator(".otk-inbox-search");
  await expect(sidebarSearch)
    .toHaveAccessibleName("Search sessions & knowledge");
  await sidebarSearch.click();

  const search = page.getByRole("dialog", {
    name: "Search sessions & knowledge",
    exact: true,
  });
  await expect(search).toBeVisible();
  await expect(search.getByRole("searchbox", {
    name: "Search sessions and knowledge",
    exact: true,
  })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(search).toBeHidden();

  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Commands", exact: true }))
    .toBeVisible();
});

test("rag.search-groups-pages-reads-and-opens-verified-session", {
  tag: ["@rag", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const current = await seed(state, "Fixture starting session");
  const target = await seed(state, "Verified fixture session");
  const reply = await fixtureWire(page);
  await openSession(state, page, current.id);
  const dialog = await openKnowledge(page);
  await reply("rag.status", available);
  await dialog.getByRole("button", { name: "Sessions", exact: true }).click();
  const field = dialog.getByRole("searchbox");
  await field.fill("indexed words");
  await field.press("Enter");
  const session: RagHit = {
    id: "group",
    ref: "fixture-session",
    kind: "session",
    title: "Verified fixture session",
    snippet: "<button>Never a result button</button>",
    passageCount: 3,
    session: { sessionID: target.id },
  };
  expect(
    await reply("rag.search", {
      hits: [session],
      total: 2,
      nextCursor: "2",
      issues: [{ source: "notes", message: "Notes temporarily unavailable" }],
    }),
  ).toMatchObject({ query: "indexed words", kinds: ["session"] });
  await expect(dialog.getByRole("heading", { name: session.title }))
    .toHaveCount(1);
  await expect(dialog.getByText(session.snippet, { exact: true }))
    .toBeVisible();
  await expect(dialog.getByRole("button", { name: "Never a result button" }))
    .toHaveCount(0);
  await expect(dialog.getByText("3 passages")).toBeVisible();
  await expect(dialog.getByText("Some sources could not be searched."))
    .toBeVisible();
  await dialog.getByRole("button", { name: "Load more" }).click();
  expect(await reply("rag.search", { hits: [note], total: 2, issues: [] }))
    .toMatchObject({ cursor: "2" });
  await expect(dialog.getByText("2 of 2 results")).toBeVisible();

  const card = dialog.getByRole("listitem").filter({ hasText: session.title });
  await card.getByRole("button", { name: "Read", exact: true }).click();
  const first: RagDocument = {
    title: "Session passage",
    kind: "session",
    blocks: [{ text: "Anchor match", matched: true }],
    page: 1,
    pages: 2,
    nextCursor: "2",
  };
  expect(await reply("rag.read", first)).toMatchObject({ ref: session.ref });
  const reader = dialog.getByRole("region", { name: "Passage reader" });
  await expect(reader.locator(".is-matched")).toHaveText("Anchor match");
  await reader.getByRole("button", { name: "Next", exact: true }).click();
  expect(
    await reply("rag.read", {
      ...first,
      blocks: [{ text: "Next page" }],
      page: 2,
      nextCursor: undefined,
      previousCursor: "1",
    }),
  ).toMatchObject({ ref: session.ref, cursor: "2" });
  await expect(reader.getByText("Page 2 of 2")).toBeVisible();
  await reader.getByRole("button", { name: "Previous", exact: true }).click();
  expect(await reply("rag.read", first)).toMatchObject({ cursor: "1" });
  await expect(reader.getByText("Anchor match")).toBeVisible();
  await reader.getByRole("button", { name: "Back", exact: true }).click();
  await expect(dialog.getByText(note.snippet, { exact: true })).toBeVisible();
  await expect(
    dialog.getByRole("button", { name: "Open session", exact: true }),
  ).toHaveCount(1);
  await card.getByRole("button", { name: "Open session", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`${target.id}$`));
  await expect(dialog).toBeHidden();
});

test("rag.retry-and-experimental-ask-citations-and-abstention", {
  tag: ["@rag", "@isolated"],
}, async ({ isolatedState: state, page }) => {
  const current = await seed(state, "Fixture starting session");
  const reply = await fixtureWire(page);
  await openSession(state, page, current.id);
  const dialog = await openKnowledge(page);
  await reply("rag.status", available);
  const field = dialog.getByRole("searchbox");
  await field.fill("captured query");
  await field.press("Enter");
  const failed = await reply("rag.search", null, true);
  await expect(dialog.getByRole("alert")).toBeVisible();
  await field.fill("edited query");
  await dialog.getByRole("button", { name: "Retry", exact: true }).click();
  expect(await reply("rag.search", { hits: [], issues: [], total: 0 })).toEqual(
    failed,
  );
  await expect(dialog.getByText("No matching passages.")).toBeVisible();

  await dialog.getByRole("button", { name: "Ask (Experimental)", exact: true })
    .click();
  await expect(dialog.getByText(/Experimental: answers can be wrong/))
    .toBeVisible();
  await field.fill("What is the answer?");
  await dialog.getByRole("button", { name: "Ask", exact: true }).click();
  expect(
    await reply("rag.ask", {
      found: true,
      answer: "See [1]. Ignore [2].",
      citations: [{ id: 1, hit: note }],
      warnings: [],
    }),
  ).toMatchObject({ question: "What is the answer?" });
  await expect(dialog.getByRole("button", { name: "[2]", exact: true }))
    .toHaveCount(0);
  await dialog.getByRole("button", { name: "[1]", exact: true }).click();
  expect(
    await reply("rag.read", {
      title: note.title,
      kind: "note",
      blocks: [{ text: "The cited passage" }],
    }),
  ).toMatchObject({ ref: note.ref });
  await expect(dialog.getByText("The cited passage")).toBeVisible();
  await dialog.getByRole("button", { name: "Back", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "[1]", exact: true }))
    .toBeVisible();

  await field.fill("Unknown question");
  await field.press("Enter");
  await reply("rag.ask", {
    found: false,
    answer: "No supported answer.",
    citations: [{ id: 1, hit: note }],
    warnings: [],
  });
  await expect(dialog.getByText("No supported answer.", { exact: true }))
    .toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Closest passages" }))
    .toBeVisible();
  await expect(dialog.getByRole("heading", { name: note.title })).toBeVisible();
});
