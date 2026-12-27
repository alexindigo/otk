// SPDX-License-Identifier: LGPL-3.0-only
import {
  connectRequests,
  type FixtureRequest,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import { assert, assertEquals } from "@std/assert";
import { createIndex, createTranscripts, SidecarConnection } from "@otk/client";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import { shellEntry } from "./shell-fixture.ts";

Deno.test("streamed bodies paint without releasing admission before their metadata coverage settles", async () => {
  const frames: FixtureRequest[] = [];
  const connection = new SidecarConnection("http://fixture.invalid", {
    status() {},
    frame() {},
  }, {
    messages: { ...fixtureMessagePolicy, concurrency: 1 },
  });
  connection.send = (frame) => {
    if (frame.t === "request") frames.push(frame);
  };
  connection.subscribe = () => {};
  connection.supports = () => false;
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  const sessions = ["s0", "s1"].map((sessionID) => ({
    sidecarId: "scope",
    sessionID,
  }));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    owner.setDemand({
      scope: { sidecarId: "scope", directory: "/p" },
      sessions,
      selected: sessions[0],
    });
    assertEquals(frames.length, 1);
    const request = frames[0], clock = { epoch: "source", seq: 0 };
    const page: import("@otk/protocol").MessagePage = {
      sessionID: "s0",
      version: { generation: 1, revision: 0 },
      clock,
      from: clock,
      session: {
        id: "s0",
        directory: "/p",
        projectID: "p",
        title: "Selected",
        archived: false,
        time: { created: 1, updated: 1 },
      },
      items: Array.from(
        { length: 10 },
        (_, i) => ({
          id: `m${i}`,
          sessionID: "s0",
          role: "user",
          time: { created: i },
          parts: [],
        }),
      ),
      older: null,
      catchup: [],
      turns: {},
      helpers: {},
      recovering: [],
    };
    const load: import("@otk/protocol").LoadCoverage = {
      id: request.ref.key,
      scope: { kind: "session-messages", sessionID: "s0" },
      boundary: { kind: "page", limit: 10 },
      generation: "source",
      revision: 1,
      state: "loading",
    };
    owner.receive("scope", {
      t: "load.chunk",
      request: request.ref,
      epoch: 0,
      load,
      data: { kind: "message-page", page },
    }, true);
    await settle();
    assertEquals(
      owner.get(sessions[0])!.state.messageIDs.length,
      10,
      "atomic bodies still paint before metadata",
    );
    assertEquals(
      frames.length,
      1,
      "unfinished metadata still owns the one admission slot",
    );
    replyRequest(connection.rpc, request, {
      ...page,
      load: { ...load, revision: 2, state: "complete" },
    });
    await settle();
    assertEquals(owner.get(sessions[0])!.state.load?.state, "complete");
    assertEquals(
      frames.length,
      2,
      "settlement admits the next warm transcript",
    );
    assertEquals(Reflect.get(frames[1].params as object, "sessionID"), "s1");
  } finally {
    owner.stop();
    connection.rpc.close();
  }
});

Deno.test("an explicit earlier read does not discard a painted newest page's metadata", async () => {
  const frames: FixtureRequest[] = [];
  const connection = new SidecarConnection("http://fixture.invalid", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      frames.push(frame);
    }
  };
  connection.subscribe = () => {};
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  const selected = { sidecarId: "server", sessionID: "a" };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  let earlier: Promise<void> | undefined;
  try {
    owner.setDemand({
      scope: { sidecarId: "server", directory: "/p" },
      sessions: [selected],
      selected,
    });
    const [request] = frames;
    const page = fixturePage("a", [{
      id: "newer",
      role: "user",
      sessionID: "a",
      time: { created: 2 },
      parts: [],
    }]);
    page.older = "fixture:1";
    const load = {
      id: request.ref.key,
      scope: { kind: "session-messages", sessionID: "a" },
      boundary: { kind: "page", limit: 10 },
      generation: "source",
      revision: 1,
      state: "loading",
    } as const;
    owner.receive("server", {
      t: "load.chunk",
      request: request.ref,
      epoch: 0,
      load,
      data: { kind: "message-page", page },
    }, true);
    await settle();
    const transcript = owner.get(selected)!;
    assertEquals(transcript.state.messageIDs, ["newer"]);
    earlier = transcript.older();
    await settle();
    replyRequest(connection.rpc, request, {
      ...page,
      session: { ...page.session, title: "Covered title" },
      load: { ...load, revision: 2, state: "complete" },
    });
    await settle();
    assertEquals(transcript.state.info?.title, "Covered title");
    assertEquals(frames.length, 2);
    const older = { ...page.items[0], id: "older", time: { created: 1 } };
    replyRequest(
      connection.rpc,
      frames[1],
      fixturePage("a", [older], "fixture:1"),
    );
    await earlier;
    assertEquals(transcript.state.messageIDs, ["older", "newer"]);
  } finally {
    owner.stop();
    connection.rpc.close();
    await earlier;
  }
});

Deno.test("a reduced metadata change touches only its transcript and borrowed helper consumers", () => {
  const index = createIndex();
  const sessions = Array.from(
    { length: 251 },
    (_, i) => ({ sidecarId: "scope", sessionID: `s${i}` }),
  );
  index.receive("scope", {
    t: "index.snapshot",
    rev: 0,
    entries: [
      ...sessions.map((target) => shellEntry(target.sessionID)),
      shellEntry("outside"),
    ],
  });
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.subscribe = () => {};
  connection.send = () => {};
  let reads = 0;
  const options = {
    connection: () => connection,
    entry: (server: string, id: string) => {
      reads++;
      return index.get(server, id);
    },
    changes: () => ({
      revision: 1,
      ids: ["outside"],
      structural: false,
      metadata: [],
    }),
  };
  const owner = createTranscripts(options);
  try {
    owner.setDemand({
      scope: { sidecarId: "scope", directory: "/p" },
      sessions,
      selected: sessions[0],
    });
    reads = 0;
    const frame = {
      t: "index.patch" as const,
      rev: 1,
      ops: [{
        op: "digest" as const,
        id: "outside",
        revision: 1,
        summary: { state: "ready" as const, revision: 1 },
        turns: { upsert: {}, remove: [] },
        deleted: null,
      }],
    };
    index.receive("scope", frame);
    owner.receive("scope", frame, true);
    assertEquals(
      reads,
      0,
      "Unrelated metadata cannot visit every warm transcript",
    );
  } finally {
    owner.stop();
    connection.rpc.close();
  }
});

Deno.test("scope admission indexes target priority once instead of rescanning membership for each queued comparison", () => {
  let reads = 0, admitted = 0;
  const sessions = Array.from({ length: 251 }, (_, i) => ({
    sidecarId: "scope",
    get sessionID() {
      reads++;
      return `s${i}`;
    },
  }));
  const connection = new SidecarConnection("http://example.test", {
    status() {},
    frame() {},
  }, { messages: fixtureMessagePolicy });
  connection.subscribe = () => {};
  connection.send = (frame) => {
    if (frame.t === "request") admitted++;
  };
  connectRequests(connection.rpc);
  const owner = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  try {
    owner.setDemand({
      scope: { sidecarId: "scope", directory: "/scale" },
      sessions,
      selected: sessions.at(-1),
    });
    // The selected session synchronizes alone.
    assertEquals(admitted, 1);
    assert(
      reads <= sessions.length * 16,
      `251-member admission reread identity ${reads} times`,
    );
  } finally {
    owner.stop();
    connection.rpc.close();
  }
});
