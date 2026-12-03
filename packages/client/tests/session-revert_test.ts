// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import * as client from "@otk/client";
import {
  type ContentSession,
  type Message,
  promptTextBlocks,
  type RevertInfo,
} from "@otk/protocol";

export function revertFixture(
  branchHistory?: Parameters<
    typeof client.createSessionRevert
  >[0]["branchHistory"],
) {
  const state: client.SessionState = {
    selection: { sidecarId: "local", sessionID: "a" },
    content: client.emptyContent(),
    loading: false,
    paging: false,
    exhausted: true,
    continuity: "ready",
  };
  const listeners = new Set<(state: client.SessionState) => void>();
  const calls: unknown[] = [];
  let result = Promise.resolve({ id: "a" } as ContentSession);
  const owner = client.createSessionRevert({
    branchHistory,
    drafts: client.createDrafts(),
    status: { working: () => false, subscribe: () => () => {} },
    session: {
      state,
      subscribe: (listener: (state: client.SessionState) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
    actions: {
      abort: () => Promise.resolve(),
      revert: (target, messageID) => {
        calls.push(["revert", target, messageID]);
        return result;
      },
      restore: (target) => {
        calls.push(["restore", target]);
        return result;
      },
    },
  });
  return {
    state,
    calls,
    owner,
    result: (value: Promise<ContentSession>) => {
      result = value;
    },
    change: (id: string) => {
      state.selection = { sidecarId: "local", sessionID: id };
      for (const listener of listeners) listener(state);
    },
  };
}
Deno.test("revert Retry replays the failed mutation rather than saving a copy", async () => {
  let copies = 0;
  const f = revertFixture({
    state: { branches: [], pending: false },
    prepare: () => Promise.resolve(),
    stageEnded() {},
    committed() {},
    retryCopy: () => {
      copies++;
      return Promise.resolve();
    },
  });
  try {
    f.state.content.messages = [{
      id: "p",
      sessionID: "a",
      role: "user",
      time: { created: 1 },
      parts: [],
    }];
    await f.owner.revertTo("p");
    f.result(Promise.reject(new Error("Mutation refused")));
    await f.owner.confirm();
    assertEquals(f.owner.state.phase, "failed");
    f.result(Promise.resolve({ id: "a" } as ContentSession));
    await f.owner.retry();
    assertEquals(copies, 0);
    assertEquals(f.calls, [
      ["revert", { sidecarId: "local", sessionID: "a" }, "p"],
      ["revert", { sidecarId: "local", sessionID: "a" }, "p"],
    ]);
    assertEquals(f.owner.state.phase, "idle");
  } finally {
    f.owner.dispose();
  }
});

Deno.test("an absent stage closes a saved copy without consulting loaded messages", () => {
  const settlements: string[] = [];
  const branches: client.SavedBranch[] = [];
  const history = {
    state: {
      branches,
      pending: false,
    },
    prepare: () => Promise.resolve(),
    stageEnded: () => settlements.push("unconfirmed"),
    committed: () => settlements.push("replaced"),
  };
  const f = revertFixture(history);
  f.state.content.revert = { boundaryID: "p", messageIDs: ["p"], files: [] };
  f.change("a");
  branches.push({ pending: true } as client.SavedBranch);
  f.state.content.revert = null;
  f.change("a");
  assertEquals(settlements, ["unconfirmed"]);
  f.owner.dispose();
});
Deno.test("revert owner serializes intents without optimistic content and retires old selection results", async () => {
  const f = revertFixture(), held = Promise.withResolvers<ContentSession>();
  f.state.content.messages = [{
    id: "prompt",
    sessionID: "a",
    role: "user",
    time: { created: 1 },
    parts: [],
  }];
  f.result(held.promise);
  await f.owner.revertTo("prompt");
  const pending = f.owner.confirm();
  assertEquals(f.owner.state.pending, "revert");
  assertEquals(f.state.content.revert, null);
  await f.owner.restore();
  assertEquals(f.calls.length, 1);
  f.change("b");
  assertEquals(f.owner.state.pending, undefined);
  held.reject(new Error("Old failure"));
  await pending;
  assertEquals(f.owner.state.error, undefined);
  f.result(Promise.reject(new Error("Restore refused")));
  await f.owner.restore();
  assertEquals(
    f.owner.state.error && f.owner.state.error.failure?.reason,
    "OTK has no further details",
  );
  f.result(Promise.resolve({ id: "b" } as ContentSession));
  await f.owner.restore();
  assertEquals(f.owner.state.error, undefined);
  assertEquals(f.state.content.revert, null);
  f.owner.dispose();
});
for (const copy of ["manifest-only", "partial", "complete"] as const) {
  Deno.test(`second idle Undo confirms once when the first copy is ${copy}`, async () => {
    const history = client.createState<client.BranchHistoryState>({
      branches: [],
      pending: false,
    });
    const capture = Promise.withResolvers<void>();
    const f = revertFixture({ ...history, prepare: () => capture.promise });
    const text = (id: string, value: string): Message["parts"] => [{
      id,
      kind: "text",
      synthetic: false,
      blocks: promptTextBlocks(value),
    }];
    const prompt = (id: string, created: number): Message => ({
      id,
      sessionID: "a",
      role: "user",
      time: { created },
      parts: text(id, id),
    });
    const reply = (replyTo: string, created: number): Message => ({
      id: `${replyTo}-reply`,
      sessionID: "a",
      role: "assistant",
      replyTo,
      time: { created },
      agent: "build",
      model: { provider: "fixture", model: "model" },
      tokens: {
        input: null,
        output: null,
        reasoning: null,
        cache: { read: null, write: null },
      },
      cost: null,
      interrupted: false,
      parts: text(`${replyTo}-reply`, `Reply to ${replyTo}`),
    });
    const head = [prompt("first", 1), reply("first", 2)];
    const tail = [prompt("second", 3), reply("second", 4)];
    const messages = [...head, ...tail];
    const session: ContentSession = {
      id: "a",
      directory: "/project",
      title: "A",
      projectID: "p",
      time: { created: 1, updated: 4 },
      archived: false,
    };
    const confirmAndPublish = async (
      excluded: Message[],
      remaining: Message[],
      latestPrompt?: string,
    ) => {
      const boundaryID = excluded[0].id;
      const revert = {
        boundaryID,
        messageIDs: excluded.map((m) => m.id),
        files: [],
      };
      f.result(Promise.resolve({ ...session, revert }));
      const previousCalls = f.calls.length;
      const operation = f.owner.confirm();
      assertEquals(f.calls.length, previousCalls + 1);
      f.state.content = { ...f.state.content, revert, messages: remaining };
      f.state.latestPrompt = latestPrompt ? { id: latestPrompt } : undefined;
      f.state.clock = { epoch: `rollback-${boundaryID}`, seq: 0 };
      f.change("a");
      await operation;
    };
    try {
      f.state.content.messages = messages;
      f.state.latestPrompt = { id: "second" };
      await f.owner.undo();
      await confirmAndPublish(tail, head, "first");
      await f.owner.undo();
      assertEquals(f.owner.state.messages, messages);

      const savedTail = tail.map((m): Message => ({
        ...m,
        parts: text(m.id, `Saved ${m.id}`),
      }));
      const copyMessages = {
        "manifest-only": [],
        partial: savedTail.slice(0, 1),
        complete: [...savedTail.toReversed(), prompt("outside-stage", 5)],
      }[copy];
      history.update((state) => {
        state.branches = [{
          id: "copy-second",
          boundary: "second",
          capturedIDs: tail.map((m) => m.id),
          created: 4,
          session,
          messages: copyMessages,
          turns: {},
          prompts: [],
          drafts: [],
          pending: true,
          bytes: 1,
        }];
      });
      const retained = copy === "complete" ? savedTail : tail;
      assertEquals(f.owner.state.recordState?.phase, "saved");
      assertEquals(f.owner.state.recordState?.messages, retained);
      assertEquals(f.owner.state.messages, messages);

      await confirmAndPublish(messages, []);
      assertEquals(
        f.calls,
        ["second", "first"].map((id) => [
          "revert",
          { sidecarId: "local", sessionID: "a" },
          id,
        ]),
      );
      assertEquals(f.owner.state.recordState?.record.boundaryID, "first");
      assertEquals(f.owner.state.recordState?.messages, [...head, ...retained]);
    } finally {
      f.owner.dispose();
      capture.resolve();
    }
  });
}
Deno.test("strip projects the boundary and exact message identities without counts", () => {
  const f = revertFixture();
  const revert: RevertInfo = {
    boundaryID: "p",
    messageIDs: ["p", "context", "reply"],
    files: [{ path: "a.ts", additions: 2, deletions: 1 }],
  };
  const strip = f.owner.strip({ ...client.emptyContent(), revert });
  assert(strip);
  assertEquals(strip, {
    boundaryID: "p",
    messageIDs: revert.messageIDs,
    preview: "p",
    files: revert.files,
  });
  assertEquals(f.owner.strip(client.emptyContent()), undefined);
  assertEquals(
    f.owner.strip({
      ...client.emptyContent(),
      revert: { boundaryID: "p", messageIDs: ["p"], files: [] },
    })?.boundaryID,
    "p",
  );
  f.owner.dispose();
});
