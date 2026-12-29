// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { LoadCoverage } from "@otk/protocol";
import {
  tailNewerPresentation,
  transcriptAriaBusy,
  transcriptStatus,
} from "../components/transcript-status.ts";

const pendingLoad: LoadCoverage = {
  id: "head",
  scope: { kind: "session-messages", sessionID: "session" },
  boundary: { kind: "page", limit: 10 },
  generation: "pending",
  revision: 0,
  state: "loading",
};

const liveHistoryLoad: LoadCoverage = {
  ...pendingLoad,
  generation: "source:1:epoch",
  revision: 1,
  state: "loading",
};

Deno.test("terminal failure and missing continuity never report loading status or aria-busy", () => {
  for (const continuity of ["missing", "loading", "ready"]) {
    const input = { loading: false, paging: false, continuity, messageIDs: [] };
    assertEquals(transcriptAriaBusy(input), false);
    assertEquals(transcriptStatus(input), "");
  }
  const failed = {
    loading: false,
    paging: false,
    continuity: "missing",
    messageIDs: [],
    transcript: {
      state: { load: undefined, messageIDs: [], syncState: "idle" as const },
      progress: () => ({ text: "Stale read progress" }),
    },
  };
  assertEquals(transcriptAriaBusy(failed), false);
  assertEquals(transcriptStatus(failed), "");
});

Deno.test("initial empty load shows Loading messages and aria-busy=true", () => {
  const initial = {
    loading: true,
    paging: false,
    continuity: "loading",
    messageIDs: [],
  };
  assertEquals(transcriptAriaBusy(initial), true);
  assertEquals(transcriptStatus(initial), "Loading messages...");

  const retryEmpty = {
    loading: true,
    paging: false,
    continuity: "missing",
    messageIDs: [],
  };
  assertEquals(transcriptAriaBusy(retryEmpty), true);
  assertEquals(transcriptStatus(retryEmpty), "Loading messages...");

  const emptyActiveLoad = {
    loading: false,
    paging: false,
    continuity: "loading",
    messageIDs: [],
    transcript: {
      state: { load: pendingLoad, messageIDs: [] },
      progress: () => ({ text: "Waiting for source" }),
    },
  };
  assertEquals(transcriptAriaBusy(emptyActiveLoad), false);
  assertEquals(transcriptStatus(emptyActiveLoad), "Waiting for source");
});

Deno.test("painted rows with pending load.state=loading never flash Loading messages and keep aria-busy=false", () => {
  // Matches held-window.spec.ts:43 and cached preview frame-0 paint.
  const heldPreview = {
    loading: false,
    paging: false,
    continuity: "ready",
    messageIDs: ["m1", "m2"],
    transcript: {
      state: {
        load: pendingLoad,
        messageIDs: ["m1", "m2"],
        syncState: "cached" as const,
      },
      progress: () => ({ text: "Loading messages..." }),
    },
  };
  assertEquals(transcriptAriaBusy(heldPreview), false);
  assertEquals(transcriptStatus(heldPreview), "");

  // Even when loading=true with rows already painted, never flash Loading messages.
  const refreshingWithRows = {
    loading: true,
    paging: false,
    continuity: "ready",
    messageIDs: ["m1"],
    transcript: {
      state: { load: pendingLoad, messageIDs: ["m1"] },
    },
  };
  assertEquals(transcriptAriaBusy(refreshingWithRows), true);
  assertEquals(transcriptStatus(refreshingWithRows), "");
});

Deno.test("painted rows surface only explicit paging or post-paint history progress", () => {
  const paging = {
    loading: false,
    paging: true,
    continuity: "ready",
    messageIDs: ["m1"],
  };
  assertEquals(transcriptAriaBusy(paging), true);
  assertEquals(transcriptStatus(paging), "Loading earlier messages...");

  // Matches progress.spec.ts:211 post-paint live history completion.
  const postPaintHistory = {
    loading: false,
    paging: false,
    continuity: "ready",
    messageIDs: ["m1"],
    transcript: {
      state: {
        load: liveHistoryLoad,
        messageIDs: ["m1"],
        syncState: "live" as const,
      },
      progress: () => ({ text: "Loading history" }),
    },
  };
  assertEquals(transcriptAriaBusy(postPaintHistory), false);
  assertEquals(transcriptStatus(postPaintHistory), "Loading history");
});

Deno.test("tailNewerPresentation projects newerMessages owner states without deriving from behind", () => {
  const retry = () => Promise.resolve();
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "idle" },
      messageCount: 5,
      liveStreaming: false,
    }),
    "none",
  );
  assertEquals(
    tailNewerPresentation({
      newerMessages: undefined,
      messageCount: 5,
      liveStreaming: false,
    }),
    "none",
  );
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "loading" },
      messageCount: 5,
      liveStreaming: false,
    }),
    "loading",
  );
  for (const reason of ["retry", "lane", "resume"] as const) {
    assertEquals(
      tailNewerPresentation({
        newerMessages: { kind: "waiting", reason },
        messageCount: 5,
        liveStreaming: false,
      }),
      "loading",
      `waiting(${reason}) shows tail loading`,
    );
  }
  // Disconnected/policy waits render nothing here because ConnectionBadge
  // (ProjectInbox/Sidebar) and outage toasts already show disconnected status.
  for (const reason of ["connection", "policy"] as const) {
    assertEquals(
      tailNewerPresentation({
        newerMessages: { kind: "waiting", reason },
        messageCount: 5,
        liveStreaming: false,
      }),
      "none",
      `waiting(${reason}) hides tail loading`,
    );
  }
  // Empty transcript or active live streaming suppresses the tail indicator.
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "loading" },
      messageCount: 0,
      liveStreaming: false,
    }),
    "none",
  );
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "loading" },
      messageCount: 5,
      liveStreaming: true,
    }),
    "none",
  );
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "failed", retry },
      messageCount: 5,
      liveStreaming: true,
    }),
    "none",
  );
  // Failed state shows "Newer messages didn't load" with Retry unless an
  // existing page error already owns the error surface (never both).
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "failed", retry },
      messageCount: 5,
      liveStreaming: false,
      hasPageError: false,
    }),
    "failed",
  );
  assertEquals(
    tailNewerPresentation({
      newerMessages: { kind: "failed", retry },
      messageCount: 5,
      liveStreaming: false,
      hasPageError: true,
    }),
    "none",
  );
});
