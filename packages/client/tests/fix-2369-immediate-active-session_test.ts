// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { HarnessRoster, IndexEntry, ServerFrame } from "@otk/protocol";
import {
  fixtureMessagePolicy,
  fixturePage,
} from "../../../tests/support/message-pages.ts";
import {
  connectRequests,
  type FixtureRequest,
  fixtureRequests,
  replyRequest,
} from "../../../tests/support/request-wire.ts";
import { SidecarConnection } from "../connection.ts";
import { createIndex } from "../index.ts";
import { createServerResources } from "../server-resources.ts";
import { createSession } from "../session.ts";
import type { SidecarsState } from "../sidecars.ts";
import { createState } from "../state.ts";
import { createTranscripts } from "../transcripts.ts";
import { shellEntry } from "./shell-fixture.ts";

const target = (sessionID: string) => ({ sidecarId: "local", sessionID });
const policy = { ...fixtureMessagePolicy, concurrency: 1 };

function wire() {
  const requests: FixtureRequest[] = [];
  const subscriptions = new Set<string>();
  const connection = new SidecarConnection("http://fixture.invalid", {
    status() {},
    frame() {},
  });
  Object.defineProperty(connection, "connected", { get: () => true });
  connection.send = (frame) => {
    if (frame.t === "request" && frame.method === "session.messages") {
      requests.push(frame);
    }
  };
  connection.subscribe = (id, enabled) => {
    if (enabled) subscriptions.add(id);
    else subscriptions.delete(id);
  };
  connectRequests(connection.rpc);
  return { connection, requests, subscriptions };
}

function welcome(roster?: HarnessRoster): ServerFrame {
  return {
    t: "welcome",
    protocol: 17,
    requests: fixtureRequests(),
    sidecar: {
      version: "fixture",
      build: "fixture",
      instance: "fixture",
      harness: { kind: "fixture", version: "fixture", url: "" },
    },
    messages: policy,
    roster,
  };
}

function requestedSessions(requests: FixtureRequest[]) {
  return requests.map((r) => (r.params as { sessionID: string }).sessionID);
}

Deno.test("selected transcript starts at welcome and a later index tombstone retires it", () => {
  const { connection, requests, subscriptions } = wire();
  let entry: IndexEntry | undefined;
  const selected = target("tstv1-selected");
  const session = createSession(
    () => connection,
    () => entry,
    undefined,
    undefined,
    true,
  );
  try {
    session.open(selected);
    assertEquals(requests.length, 0, "no native reads before welcome");
    session.receive("local", welcome());
    assertEquals(requestedSessions(requests), [selected.sessionID]);
    assert(subscriptions.has(selected.sessionID));
    entry = {
      ...shellEntry(selected.sessionID),
      deleted: { at: 2, how: "provider" },
    };
    session.receive("local", { t: "index.snapshot", rev: 1, entries: [entry] });
    assertEquals(session.state.view, "deleted");
    assertEquals(session.state.content.messages, []);
    assertEquals(session.models, undefined);
    assertEquals(subscriptions.has(selected.sessionID), false);
    assertEquals(requests.length, 1);
  } finally {
    session.stop();
    connection.rpc.close();
  }
});

Deno.test("selected transcript bypasses a saturated warm queue without admitting another warm read", () => {
  const { connection, requests } = wire();
  const transcripts = createTranscripts({
    connection: () => connection,
    entry: () => undefined,
  });
  const scope = { sidecarId: "local", directory: "/project" };
  const warm = [target("tstv1-warm"), target("tstv1-queued")];
  const selected = target("tstv1-selected");
  try {
    transcripts.receive("local", welcome(), true);
    transcripts.setDemand({ scope, sessions: warm });
    assertEquals(requestedSessions(requests), [warm[0].sessionID]);
    transcripts.setDemand({ scope, sessions: warm, selected });
    assertEquals(requestedSessions(requests), [
      warm[0].sessionID,
      selected.sessionID,
    ]);
  } finally {
    transcripts.stop();
    connection.rpc.close();
  }
});

Deno.test("message page owner enables the captured session's capabilities before index.snapshot", async () => {
  const { connection, requests } = wire();
  const roster: HarnessRoster = {
    default: "host",
    instances: [
      {
        id: "host",
        kind: "host",
        version: "fixture",
        label: "Host",
        status: "connected",
        capabilities: [],
      },
      {
        id: "ctr",
        kind: "container",
        version: "fixture",
        label: "Container",
        status: "connected",
        capabilities: ["prompt", "models", "catalogs"],
      },
    ],
  };
  const sidecars = createState<SidecarsState>({
    list: [{
      id: "local",
      baseUrl: "http://fixture.invalid",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: ["prompt", "models", "catalogs"],
      connectionVersion: 1,
      roster,
    }],
  });
  const index = createIndex();
  const resources = createServerResources({
    index,
    sidecars: () => ({
      state: sidecars.state,
      subscribe: sidecars.subscribe,
      connection: () => connection,
      start() {},
      stop() {},
      add: () => Promise.resolve("local"),
      remove() {},
    }),
  });
  const selected = target("tstv1-selected");
  // Until the owner reaches the resources port, a multi-instance sidecar
  // cannot infer capabilities for this session.
  const session = createSession(
    () => connection,
    resources.entry,
    undefined,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (target, owner) =>
      resources.rememberSessionOwner(target.sidecarId, target.sessionID, owner),
  );
  try {
    const frame = welcome(roster);
    resources.receive("local", frame);
    session.receive("local", frame);
    session.open(selected);
    assertEquals(
      resources.declares("local", "prompt", selected.sessionID),
      false,
    );
    assertEquals(resources.linked("local", selected.sessionID), false);
    const request = requests[0];
    assert(request);
    const page = fixturePage(selected.sessionID);
    replyRequest(connection.rpc, request, {
      ...page,
      session: { ...page.session, owner: "ctr" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(index.getMetadata("local", selected.sessionID), undefined);
    assertEquals(session.state.info?.owner, "ctr");
    assertEquals(
      resources.declares("local", "prompt", selected.sessionID),
      true,
    );
    assertEquals(
      resources.declares("local", "models", selected.sessionID),
      true,
    );
    assertEquals(resources.linked("local", selected.sessionID), true);
    resources.directoryCatalog(
      "local",
      page.session.directory,
      selected.sessionID,
    )
      .release();

    const version = { generation: 0, revision: 1 };
    session.receive("local", {
      t: "transcript.invalidated",
      sessionID: selected.sessionID,
      instanceID: "host",
      fromInstanceID: "ctr",
      reason: "owner-changed",
      version,
    });
    const refresh = requests[1];
    assert(refresh);
    replyRequest(connection.rpc, refresh, {
      ...page,
      version,
      session: { ...page.session, owner: "host" },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(session.state.info?.owner, "host");
    assertEquals(
      resources.declares("local", "prompt", selected.sessionID),
      false,
    );
    assertEquals(resources.linked("local", selected.sessionID), true);
  } finally {
    session.stop();
    resources.stop();
    connection.rpc.close();
  }
});
