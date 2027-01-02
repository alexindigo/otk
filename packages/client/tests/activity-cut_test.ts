// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { AssistantMessage, EntityState, Message } from "@otk/protocol";
import {
  activeTurnKey,
  createSessionActivityCut,
  isToolCallLive,
  projectTurnActivity,
  savedTurnActivity,
} from "../activity-cut.ts";
import { createEntityStateStore, presentedEntity } from "../entity-state.ts";
import { createTranscriptProjection } from "../transcript-projection.ts";

function assistant(id = "a"): AssistantMessage {
  return {
    id,
    sessionID: "s",
    role: "assistant",
    replyTo: id,
    time: { created: 1 },
    agent: "build",
    tokens: {
      input: null,
      output: null,
      reasoning: null,
      cache: { read: null, write: null },
    },
    cost: null,
    interrupted: false,
    parts: [],
  };
}

Deno.test("ActivityCut reads fresh own execution and raw-ID composer scope, not the lamp", () => {
  let entity: EntityState | undefined = {
    ...presentedEntity("session", "s", "blocked"),
    composerLink: "running",
    evidence: {
      nativeRun: true,
      work: true,
      permissions: 1,
      questions: 0,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
    },
  };
  const store = createEntityStateStore({
    read: (): Readonly<Record<string, EntityState>> =>
      entity ? { "session:s": entity } : {},
  });
  const read = () => createSessionActivityCut(store, "s");
  assertEquals(read().ownExecution, { state: "running", active: true });
  assertEquals(read().composerLink, "running");
  entity = {
    ...entity,
    evidence: { ...entity.evidence!, nativeRun: undefined },
  };
  assertEquals(read().ownExecution, { state: "settled", active: false });
  store.stale(true);
  assertEquals(read().ownExecution, { state: "unknown", active: false });
  assertEquals(read().freshness, "stale");
  assertEquals(read().composerLink, "none");
  store.stale(false);
  entity = undefined;
  assertEquals(read().ownExecution, { state: "unknown", active: false });
  assertEquals(read().freshness, "fresh");
});

Deno.test("ActivityCut standalone fallback is explicit and fresh", () => {
  for (const busy of [true, false]) {
    const cut = createSessionActivityCut(undefined, undefined, busy);
    assertEquals(cut.freshness, "fresh");
    assertEquals(cut.ownExecution, {
      state: busy ? "running" : "settled",
      active: busy,
    });
  }
});

Deno.test("activeTurnKey never crosses a new committed prompt into a historical reply", () => {
  const projection = createTranscriptProjection();
  const user: Message = {
    id: "new",
    sessionID: "s",
    role: "user",
    time: { created: 2 },
    parts: [],
  };
  projection.reset([assistant(), user]);
  const state = projection.state;
  const cut = createSessionActivityCut(undefined, undefined, true);
  assertEquals(
    activeTurnKey(cut, state.replyIDs, state.repliesByID, new Set()),
    undefined,
  );
  assertEquals(
    activeTurnKey(cut, state.replyIDs, state.repliesByID, new Set(["new"])),
    "reply:a",
  );
  state.repliesByID.new.pending = true;
  assertEquals(
    activeTurnKey(cut, state.replyIDs, state.repliesByID, new Set()),
    "reply:a",
  );
  projection.reset([assistant(), user, {
    ...assistant("new-reply"),
    time: { created: 3 },
  }]);
  assertEquals(
    activeTurnKey(cut, state.replyIDs, state.repliesByID, state.queuedIDs),
    "reply:new-reply",
  );
  assertEquals(
    activeTurnKey(
      createSessionActivityCut(undefined, undefined),
      state.replyIDs,
      state.repliesByID,
      state.queuedIDs,
    ),
    undefined,
  );
});

Deno.test("turn projection narrows the cut by identity and slice, not message finality", () => {
  const cut = createSessionActivityCut(undefined, undefined, true);
  const input = {
    isActiveTurn: true,
    isTailSlice: true,
    messageTerminal: false,
    hasActiveRecord: false,
  };
  assertEquals(projectTurnActivity(cut, input), {
    live: true,
    streaming: true,
    progress: true,
    counting: true,
  });
  assertEquals(projectTurnActivity(cut, { ...input, messageTerminal: true }), {
    live: true,
    streaming: false,
    progress: false,
    counting: true,
  });
  assertEquals(
    projectTurnActivity(cut, {
      ...input,
      messageTerminal: true,
      hasActiveRecord: true,
    }).progress,
    true,
  );
  for (const change of [{ isActiveTurn: false }, { isTailSlice: false }]) {
    assertEquals(
      projectTurnActivity(cut, { ...input, ...change }),
      savedTurnActivity(),
    );
  }
  for (const state of ["settled", "unknown"] as const) {
    assertEquals(
      projectTurnActivity(
        { ...cut, ownExecution: { state, active: false } },
        input,
      ),
      savedTurnActivity(),
    );
  }
});

Deno.test("tool live eligibility requires the authoritative turn and an open nonterminal call", () => {
  for (
    const status of [
      "pending",
      "running",
      "completed",
      "error",
      "denied",
    ] as const
  ) {
    assertEquals(isToolCallLive(false, { status, time: { start: 0 } }), false);
    assertEquals(
      isToolCallLive(true, { status, time: { start: 0 } }),
      status === "running" || status === "pending",
    );
    assertEquals(isToolCallLive(true, { status, time: {} }), false);
    assertEquals(
      isToolCallLive(true, { status, time: { start: 0, end: 1 } }),
      false,
    );
  }
});
