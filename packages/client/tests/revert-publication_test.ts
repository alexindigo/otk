// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import {
  type BranchHistoryState,
  createDrafts,
  createSessionRevert,
  createState,
  emptyContent,
  revertPresentation,
  type SessionState,
} from "@otk/client";
import type { ContentSession, Message, RevertInfo } from "@otk/protocol";
const message = (id: string): Message => ({
  id,
  sessionID: "a",
  role: id.endsWith("-context") ? "context" : "user",
  time: { created: 1 },
  parts: [],
});
const reverted = (id: string): RevertInfo => ({
  boundaryID: id,
  messageIDs: id === "p1" ? ["p1", "p2"] : [id],
  files: [],
  prompt: {
    input: id,
    mode: "normal",
    parts: [{ kind: "text", text: id }],
    time: 1,
  },
});
const info = (revert?: RevertInfo): ContentSession => ({
  id: "a",
  directory: "/project",
  projectID: "p",
  title: "A",
  time: { created: 1, updated: 1 },
  archived: false,
  revert,
});
function fixture(
  acquireBoundary = false,
  branchHistory?: Parameters<typeof createSessionRevert>[0]["branchHistory"],
  recordFor = reverted,
) {
  const session = createState<SessionState>({
    selection: { sidecarId: "local", sessionID: "a" },
    latestPrompt: { id: "p2" },
    clock: { epoch: "initial", seq: 0 },
    content: { ...emptyContent(), messages: [message("p1"), message("p2")] },
    loading: false,
    paging: false,
    exhausted: true,
    continuity: "ready",
  });
  const calls: string[] = [], drafts = createDrafts();
  let refused: Error | undefined;
  const owner = createSessionRevert({
    branchHistory,
    session: {
      ...session,
      ...(acquireBoundary && {
        transcripts: {
          get: () => ({
            ensure: (id: string) => {
              session.update((state) => {
                state.content.messages.push(message(id));
              });
              return Promise.resolve();
            },
          }),
        },
      }),
    },
    drafts,
    status: { working: () => false, subscribe: () => () => {} },
    actions: {
      abort: () => Promise.resolve(),
      revert: (_target, id) => {
        calls.push(id);
        if (refused) return Promise.reject(refused);
        return Promise.resolve(info(recordFor(id)));
      },
      restore: () => {
        calls.push("restore");
        return Promise.resolve(info());
      },
    },
  });
  const stage = (boundary: string, remaining: string[]) => {
    session.update((state) => {
      state.content.revert = recordFor(boundary);
      state.content.messages = remaining.map(message);
      const id = state.content.messages.findLast((m) => m.role === "user")?.id;
      state.latestPrompt = id ? { id } : undefined;
      state.clock = { epoch: `rollback-${boundary}`, seq: 0 };
    });
  };
  return {
    session,
    calls,
    drafts,
    owner,
    stage,
    refuse: (error: Error) => {
      refused = error;
    },
  };
}
const turn = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};
function copies(recordFor = reverted) {
  const history = createState<BranchHistoryState>({
    branches: [],
    pending: false,
  });
  const save = (
    boundary: string,
    messages = recordFor(boundary).messageIDs.map(message),
  ) => {
    const record = recordFor(boundary);
    history.update((state) => {
      state.branches = [{
        id: `copy-${boundary}`,
        boundary,
        created: 1,
        session: info(record),
        capturedIDs: record.messageIDs,
        messages,
        turns: {},
        prompts: [],
        drafts: [],
        pending: true,
        bytes: 1,
      }];
    });
  };
  return { history, save };
}
Deno.test("an unchanged first saved copy cannot replace the second Undo confirmation", async () => {
  const { history, save } = copies();
  const f = fixture(false, {
    ...history,
    prepare: (_target, boundary) => {
      save(boundary);
      return Promise.resolve();
    },
  });
  try {
    await f.owner.undo();
    const first = f.owner.confirm();
    f.stage("p2", ["p1"]);
    await first;
    await turn();
    assertEquals(f.owner.state.phase, "saved");
    assertEquals(f.drafts.current("local/a").input, "p2");

    await f.owner.undo();
    assertEquals(f.owner.state.phase, "confirming");
    history.update(() => {}); // Same copy and same native boundary.
    assertEquals(f.owner.state.phase, "confirming");
    assertEquals(f.owner.state.confirmation, { kind: "undo", messageID: "p1" });
    assertEquals(f.owner.state.messages?.map((m) => m.id), ["p1", "p2"]);
    const view = () =>
      revertPresentation(f.owner.state, undefined, history.state);
    assertEquals(view().confirmationMessageID, "p1");
    assertEquals(view().recordState.phase, "saved");
    assertEquals(view().recordState.messages?.map((m) => m.id), ["p2"]);
    history.update((state) => state.branches = []);
    assertEquals(view().recordState.phase, "staged");
    assertEquals(view().recordState.copyRemoved, true);
    assertEquals(view().confirmationMessageID, "p1");
    save("p2");
    assertEquals(view().recordState.phase, "saved");
    assertEquals(view().recordState.copyRemoved, undefined);
    assertEquals(f.calls, ["p2"]);

    const second = f.owner.confirm();
    f.stage("p1", []);
    await second;
    await turn();
    assertEquals(f.calls, ["p2", "p1"]);
    assertEquals(f.owner.state.record?.boundaryID, "p1");
    assertEquals(f.owner.state.phase, "saved");
    assertEquals(f.drafts.current("local/a").input, "p1");
  } finally {
    f.owner.dispose();
  }
});
Deno.test("second Undo review retains staged bodies when a saved manifest arrives before hydration", async () => {
  const firstIDs = ["p1", "p1-context"];
  const secondIDs = ["p2", "p2-context"];
  const allIDs = [...firstIDs, ...secondIDs];
  const recordFor = (id: string): RevertInfo => ({
    ...reverted(id),
    messageIDs: id === "p2" ? secondIDs : allIDs,
  });
  const { history, save } = copies(recordFor);
  const capture = Promise.withResolvers<void>();
  const f = fixture(
    false,
    {
      ...history,
      prepare: (_target, boundary) =>
        boundary === "p2" ? capture.promise : Promise.resolve(),
    },
    recordFor,
  );
  try {
    f.session.update((state) => state.content.messages = allIDs.map(message));
    await f.owner.undo();
    const first = f.owner.confirm();
    f.stage("p2", firstIDs);
    await first;
    assertEquals(f.drafts.current("local/a").input, "p2");

    await f.owner.undo();
    assertEquals(f.owner.state.confirmation, { kind: "undo", messageID: "p1" });
    assertEquals(f.owner.state.messages?.map((m) => m.id), allIDs);
    assertEquals(f.calls, ["p2"]);

    save("p2", []);
    capture.resolve();
    await turn();
    assertEquals(f.owner.state.recordState?.phase, "saved");
    assertEquals(
      f.owner.state.recordState?.messages?.map((m) => m.id),
      secondIDs,
    );

    const second = f.owner.confirm();
    assertEquals(f.calls, ["p2", "p1"]);
    assertEquals(f.drafts.current("local/a").input, "p2");

    const hydrated = secondIDs.map((id) => ({
      ...message(id),
      time: { created: 2 },
    }));
    save("p2", hydrated);
    assertEquals(f.owner.state.recordState?.messages, hydrated);

    f.stage("p1", []);
    await second;
    assertEquals(f.owner.state.record?.boundaryID, "p1");
    assertEquals(f.owner.state.messages?.map((m) => m.id), allIDs);
    assertEquals(f.drafts.current("local/a").input, "p1");
  } finally {
    capture.resolve();
    f.owner.dispose();
  }
});
Deno.test("second Undo review requires another confirmation when native message IDs change", async () => {
  const changed = ["p1", "p1-context", "p2"];
  const recordFor = (id: string) =>
    id === "p1" ? { ...reverted(id), messageIDs: changed } : reverted(id);
  const f = fixture(false, undefined, recordFor);
  try {
    await f.owner.undo();
    const first = f.owner.confirm();
    f.stage("p2", ["p1"]);
    await first;

    await f.owner.undo();
    assertEquals(f.owner.state.messages?.map((m) => m.id), ["p1", "p2"]);
    f.session.update((state) => {
      state.content.messages.push(message("p1-context"));
    });
    const review = f.owner.confirm();
    assertEquals(f.calls, ["p2"]);
    await review;
    assertEquals(f.owner.state.confirmation, { kind: "undo", messageID: "p1" });
    assertEquals(f.owner.state.messages?.map((m) => m.id), changed);

    const second = f.owner.confirm();
    assertEquals(f.calls, ["p2", "p1"]);
    f.stage("p1", []);
    await second;
    assertEquals(f.drafts.current("local/a").input, "p1");
  } finally {
    f.owner.dispose();
  }
});
for (const succeeds of [true, false]) {
  Deno.test(`an earlier capture (${succeeds}) settles its record without overwriting the next Undo`, async () => {
    const { history, save } = copies();
    const capture = Promise.withResolvers<void>();
    const f = fixture(false, {
      ...history,
      prepare: (_target, boundary) =>
        capture.promise.then(() => {
          save(boundary);
        }),
    });
    try {
      await f.owner.undo();
      const first = f.owner.confirm();
      f.stage("p2", ["p1"]);
      await first;
      await f.owner.undo();
      assertEquals(f.owner.state.recordState?.phase, "saving");
      const refusal = new Error("Native Undo refused");
      f.refuse(refusal);
      await f.owner.confirm();
      assertEquals(f.owner.state.phase, "failed");
      const intentError = f.owner.state.error;
      assert(intentError);
      if (succeeds) capture.resolve();
      else capture.reject(new Error("Archive unavailable"));
      await turn();

      const view = revertPresentation(f.owner.state, undefined, history.state);
      assertEquals(view.confirmationMessageID, "p1");
      assertEquals(f.owner.state.phase, "failed");
      assertEquals(f.owner.state.messages?.map((m) => m.id), ["p1", "p2"]);
      assertEquals(f.owner.state.error, intentError);
      assertEquals(view.recordState.record?.boundaryID, "p2");
      assertEquals(view.recordState.phase, succeeds ? "saved" : "failed");
      assertEquals(!!view.recordState.error, !succeeds);
      assertEquals(!!view.recordFailure, !succeeds);
      assertEquals(f.calls, ["p2", "p1"]);
    } finally {
      f.owner.dispose();
    }
  });
}
Deno.test("undo remains serialized until authoritative rollback publication and then targets the newly visible prompt", async () => {
  const f = fixture();
  try {
    await f.owner.undo();
    const first = f.owner.confirm();
    await turn();
    assertEquals(f.owner.state.pending, "undo");
    assertEquals(f.session.state.content.revert, null);
    assertEquals(f.drafts.current("local/a").input, "");
    await f.owner.undo();
    assertEquals(f.calls, ["p2"]);
    f.session.update((state) => {
      state.content.revert = reverted("p2");
      state.loading = true;
    });
    await turn();
    assertEquals(f.owner.state.pending, "undo");
    f.session.update((state) => {
      state.content.messages = [message("p1")];
      state.latestPrompt = { id: "p1" };
      state.clock = { epoch: "rollback-p2", seq: 0 };
      state.loading = false;
    });
    await first;
    assertEquals(f.drafts.current("local/a").input, "p2");
    await f.owner.undo();
    const second = f.owner.confirm();
    await turn();
    assertEquals(f.calls, ["p2", "p1"]);
    f.session.update((state) => {
      state.content.revert = reverted("p1");
      state.content.messages = [];
      state.latestPrompt = undefined;
      state.clock = { epoch: "rollback-p1", seq: 0 };
    });
    await second;
    assertEquals(f.drafts.current("local/a").input, "p1");
  } finally {
    f.owner.dispose();
  }
});
Deno.test("redo waits for restored messages, not just a cleared boundary or completed RPC", async () => {
  const f = fixture();
  f.session.update((state) => {
    state.content.revert = reverted("p2");
    state.content.messages = [message("p1")];
  });
  try {
    const pending = f.owner.redo();
    await turn();
    assertEquals(f.owner.state.pending, "redo");
    f.session.update((state) => {
      state.content.revert = null;
    });
    await turn();
    assertEquals(f.owner.state.pending, "redo");
    f.session.update((state) => {
      state.loading = true;
      state.content.messages = [message("p1"), message("p2")];
    });
    await turn();
    assertEquals(f.owner.state.pending, "redo");
    f.session.update((state) => {
      state.loading = false;
      state.clock = { epoch: "restored", seq: 0 };
      state.latestPrompt = { id: "p2" };
    });
    await pending;
    assertEquals(f.owner.state.pending, undefined);
  } finally {
    f.owner.dispose();
  }
});

Deno.test("undo completion follows authoritative page epoch/cutoff rather than native ID ordering or a mounted prompt", async () => {
  const f = fixture(true);
  f.session.update((state) => {
    state.latestPrompt = { id: "boundary" };
    state.content.messages = [message("z-older-history")];
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await f.owner.undo();
    const operation = f.owner.confirm();
    await turn();
    assertEquals(f.calls, ["boundary"]);
    f.session.update((state) => {
      state.clock = { epoch: "authoritative-rollback", seq: 0 };
      state.content.revert = reverted("boundary");
      state.content.messages = [message("z-older-history")];
    });
    const result = await Promise.race([
      operation.then(() => "complete"),
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still waiting"), 50);
      }),
    ]);
    assertEquals(result, "complete");
    assertEquals(f.drafts.current("local/a").input, "boundary");
  } finally {
    clearTimeout(timer);
    f.owner.dispose();
  }
});
