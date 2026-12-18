// SPDX-License-Identifier: LGPL-3.0-only
import {
  connectRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { assert, assertEquals } from "@std/assert";
import type {
  AgentOption,
  ClientFrame,
  ContentOp,
  ContentSession,
  Message,
} from "@otk/protocol";
import {
  createComposerSelection,
  createDrafts,
  createSession,
  SidecarConnection,
  type ToolPart,
} from "../mod.ts";

const target = { sidecarId: "server", sessionID: "s" };
const info: ContentSession = {
  id: "s",
  directory: "/project",
  title: "Session",
  projectID: "project",
  time: { created: 1, updated: 1 },
  archived: false,
};
const tool = (
  id: string,
  name = "plan_exit",
  status: ToolPart["call"]["status"] = "completed",
): ToolPart => ({
  kind: "tool",
  id,
  call: {
    tool: "external",
    name,
    summary: name,
    callID: id,
    status,
    time: {},
    selectionIntent: name === "plan_exit"
      ? { agent: "build" }
      : name === "plan_enter"
      ? { agent: "plan" }
      : undefined,
  },
});
const message = (id = "m", parts: ToolPart[] = []): Message => ({
  id,
  sessionID: "s",
  role: "user",
  time: { created: 1 },
  parts,
});
const agents: AgentOption[] = [
  {
    name: "build",
    model: { provider: "fake", model: "build-model" },
    variant: "high",
  },
  {
    name: "plan",
    model: { provider: "fake", model: "plan-model" },
    variant: "low",
  },
];
async function settle() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}
function fixture(loadAgents = () => Promise.resolve(agents)) {
  const frames: Extract<ClientFrame, { t: "request" }>[] = [];
  let sequence = 0, producerGeneration = 0;
  const checkpoints = new Map<string, number>();
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.send = (frame) => {
    if (frame.t === "request.release") {
      for (const ref of frame.refs) {
        const at = frames.findIndex((pending) => pending.ref.key === ref.key);
        if (at >= 0) frames.splice(at, 1);
      }
    }
    if (frame.t === "request") {
      frames.push(frame);
      checkpoints.set(frame.ref.id, sequence);
    }
  };
  connectRequests(connection.rpc);
  connection.supports = () => false;
  connection.subscribe = () => {};
  const session = createSession(() => connection, () => undefined);
  const drafts = createDrafts(), change = drafts.writer("server/s");
  let mutations = 0;
  const stopDrafts = drafts.subscribe(() => mutations++);
  const answer = (method: string, result: unknown) => {
    const at = frames.findIndex((frame) => frame.method === method);
    assert(at >= 0, method);
    const frame = frames.splice(at, 1)[0];
    replyRequest(
      connection.rpc,
      frame,
      method === "session.messages"
        ? {
          ...fixturePage("s", result as Message[], undefined, info, {
            epoch: "fixture",
            seq: checkpoints.get(frame.ref.id)!,
          }),
          version: { generation: producerGeneration, revision: 0 },
        }
        : result,
    );
  };
  const receive = (event: ContentOp, sidecarId = "server", sessionID = "s") =>
    session.receive(sidecarId, {
      t: "content",
      sessionID,
      event,
      clock: {
        epoch: "fixture",
        seq: sidecarId === "server" && sessionID === "s" ? ++sequence : 0,
      },
    });
  const part = (part: ToolPart, sidecarId?: string, sessionID?: string) =>
    receive({ op: "part.upsert", messageID: "m", part }, sidecarId, sessionID);
  const snapshot = async (messages = [message()]) => {
    answer("session.messages", messages);
    await settle();
  };
  const composer = (toolsLive = () => true) => {
    const toolSource = (
      listener: Parameters<typeof session.onToolCompleted>[1],
    ) => session.onToolCompleted(target, listener);
    const owner = createComposerSelection({
      draft: () => drafts.get("server/s"),
      change,
      context: () => undefined,
      connection: () => ({
        key: "socket",
        connected: true,
        agents: true,
        models: false,
      }),
      load: {
        agents: loadAgents,
        models: () =>
          Promise.resolve({ providers: [], defaultState: "unknown" }),
      },
      prefs: {
        get: () => ({ "models.favourite": [], "models.recent": [] }),
        set: () => Promise.resolve(),
      },
      get onToolCompleted() {
        return toolsLive() ? toolSource : undefined;
      },
    });
    owner.connect();
    return owner;
  };
  session.open(target);
  return {
    session,
    change,
    answer,
    snapshot,
    invalidate() {
      session.receive("server", {
        t: "transcript.invalidated",
        version: { generation: ++producerGeneration, revision: 0 },
      });
    },
    part,
    receive,
    composer,
    draft: () => drafts.get("server/s"),
    mutations: () => mutations,
    stop() {
      stopDrafts();
      session.stop();
      connection.stop();
    },
  };
}

Deno.test("plan tools switch only on live completed parts in the current session and apply the manual agent configuration", async () => {
  const f = fixture(), owner = f.composer();
  try {
    await f.snapshot();
    await owner.ready();
    f.change((draft) => ({ ...draft, input: "unsent text", agent: "plan" }));
    const before = f.mutations();
    for (const status of ["pending", "running", "error", "denied"] as const) {
      f.part(tool("exit", "plan_exit", status));
    }
    f.part(tool("other", "unrelated"));
    f.part(tool("foreign-server"), "other");
    f.part(tool("foreign-session"), "server", "child");
    await settle();
    assertEquals(f.mutations(), before);
    f.part(tool("exit"));
    await settle();
    assertEquals(f.draft().agent, "build");
    assertEquals(f.draft().model, agents[0].model);
    assertEquals(f.draft().variant, "high");
    assertEquals(f.draft().input, "unsent text");
    f.part(tool("enter", "plan_enter"));
    await settle();
    assertEquals(f.draft().agent, "plan");
    assertEquals(f.draft().model, agents[1].model);
    assertEquals(f.draft().variant, "low");
  } finally {
    owner.dispose();
    f.stop();
  }
});

Deno.test("the same composer receives tool choices once it promotes to a live session", async () => {
  const f = fixture();
  let live = false;
  const owner = f.composer(() => live);
  try {
    await f.snapshot();
    await owner.ready();
    f.change((draft) => ({ ...draft, agent: "plan" }));
    live = true;
    owner.connect();
    f.part(tool("exit-after-promotion"));
    await settle();
    assertEquals(f.draft().agent, "build");
  } finally {
    owner.dispose();
    f.stop();
  }
});

Deno.test("a coincidentally named external tool cannot choose a composer agent", async () => {
  const f = fixture(), owner = f.composer();
  try {
    await f.snapshot();
    await owner.ready();
    f.change((draft) => ({ ...draft, agent: "plan" }));
    const external = tool("external-name-only");
    delete external.call.selectionIntent;
    f.part(external);
    await settle();
    assertEquals(f.draft().agent, "plan");
  } finally {
    owner.dispose();
    f.stop();
  }
});

Deno.test("plan completion IDs cannot replay over a newer manual choice, including reconnect snapshots and history paging", async () => {
  const f = fixture(), owner = f.composer();
  try {
    await f.snapshot(Array.from({ length: 100 }, (_, i) => message(String(i))));
    f.receive({ op: "message.upsert", message: message() });
    await owner.ready();
    f.part(tool("once"));
    await settle();
    owner.chooseAgent("plan");
    const before = f.mutations();
    f.part(tool("once"));
    f.part(tool("once", "plan_exit", "running"));
    f.part(tool("once"));
    f.invalidate();
    await f.snapshot(
      Array.from(
        { length: 100 },
        (_, i) =>
          message(
            String(i),
            i === 99 ? [tool("once"), tool("reconnect-history")] : [],
          ),
      ),
    );
    f.part(tool("once"));
    f.part(tool("reconnect-history"));
    const page = f.session.older();
    f.answer("session.messages", [message("older", [tool("paged")])]);
    await page;
    f.part(tool("paged"));
    await settle();
    assertEquals(f.draft().agent, "plan");
    assertEquals(f.mutations(), before);
  } finally {
    owner.dispose();
    f.stop();
  }
});

Deno.test("opening and reopening completed history is silent but completions received during initial loading reach a late composer", async () => {
  const f = fixture();
  let owner: ReturnType<typeof f.composer> | undefined;
  try {
    f.receive({ op: "message.upsert", message: message() });
    f.part(tool("live-during-open", "plan_enter"));
    await f.snapshot([message("history", [tool("already-completed")])]);
    owner = f.composer();
    await owner.ready();
    await settle();
    assertEquals(f.draft().agent, "plan");
    owner.dispose();
    f.session.open();
    f.session.open(target);
    await settle();
    assertEquals(f.session.state.content.messages[0].id, "history");
    f.change((draft) => ({ ...draft, agent: "build" }));
    const before = f.mutations();
    owner = f.composer();
    await owner.ready();
    f.part(tool("live-during-open", "plan_enter"));
    f.part(tool("already-completed"));
    await settle();
    assertEquals(f.mutations(), before);
    assertEquals(f.draft().agent, "build");
  } finally {
    owner?.dispose();
    f.stop();
  }
});

Deno.test("plan auto-switch waits for primary agents, ignores a missing agent and disposal cancels a pending switch", async () => {
  const pending = Promise.withResolvers<AgentOption[]>();
  const f = fixture(() => pending.promise), owner = f.composer();
  try {
    await f.snapshot();
    f.change((draft) => ({ ...draft, agent: "plan" }));
    f.part(tool("missing-build"));
    pending.resolve([agents[1]]);
    await owner.ready();
    await settle();
    assertEquals(f.draft().agent, "plan");
    assertEquals(
      f.draft().model,
      undefined,
      "Missing primary agent changes nothing",
    );
  } finally {
    owner.dispose();
    f.stop();
  }
  const delayed = Promise.withResolvers<AgentOption[]>();
  const g = fixture(() => delayed.promise), disposed = g.composer();
  try {
    await g.snapshot();
    g.part(tool("late", "plan_enter"));
    disposed.dispose();
    delayed.resolve(agents);
    await settle();
    assertEquals(g.draft().agent, undefined);
    g.part(tool("after-dispose"));
    await settle();
    assertEquals(g.draft().agent, undefined);
  } finally {
    disposed.dispose();
    g.stop();
  }
});
