// SPDX-License-Identifier: LGPL-3.0-only
/** Object identity of the two request memos on real Solid: a dock that did not
 * change is the same object, and a listed question is the same request. */
import {
  assertEquals,
  assertNotStrictEquals,
  assertStrictEquals,
} from "@std/assert";
import {
  type ClientSession,
  createCurrentClient,
  createIndex,
  createServerResources,
  createSessionActions,
  emptyContent,
  SidecarConnection,
  type SidecarsState,
} from "@otk/client";
import {
  DEFAULT_PREFS,
  type EntityState,
  type PermissionRequest,
  type QuestionRequest,
  type ServerFrame,
} from "@otk/protocol";
import { createRoot, flush } from "solid-js";
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { sessionPorts } from "../shell/session-ports.ts";
import { solidState } from "../state/binding.ts";

const target = { sidecarId: "local", sessionID: "session" };
const { sessionID } = target;
const permission: PermissionRequest = {
  id: "permission",
  sessionID,
  time: 1,
  kind: "bash",
  title: "bash",
  patterns: [],
  alwaysPatterns: [],
  options: standardPermissionOptions,
  detail: { kind: "generic", summary: "Run" },
};
const question = (id: string): QuestionRequest => ({
  id,
  sessionID,
  questions: [],
});

function entity(permissions: string[], working = 0): EntityState {
  return {
    kind: "session",
    id: sessionID,
    state: permissions.length ? "blocked" : "none",
    previous: "none",
    counts: { blocked: permissions.length, working, finished: 0, unseen: 0 },
    evidence: {
      work: false,
      permissions: permissions.length,
      questions: 0,
      descendants: { blocked: 0, working: 0, finished: 0, unseen: 0 },
      requests: {
        permissions: permissions.map((id) => ({ id })),
        questions: [],
      },
    },
  };
}

function verifyDockIdentity(): void {
  const sidecars = solidState<SidecarsState>({
    list: [{
      id: target.sidecarId,
      baseUrl: "",
      label: "Local",
      status: "connected",
      harness: "connected",
      capabilities: [],
      connectionVersion: 1,
    }],
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.rpc.call = () => Promise.resolve(null) as never;
  const resources = createServerResources({
    index: createIndex(),
    factory: solidState,
    sidecars: () => ({
      state: sidecars.state,
      subscribe: () => () => {},
      connection: () => connection,
      start() {},
      stop: () => connection.stop(),
      add: () => Promise.resolve("added"),
      remove() {},
    }),
  });
  const session = {
    state: { selection: target, content: emptyContent() },
    onToolCompleted: () => () => {},
  } as unknown as ClientSession;
  const ports = sessionPorts({
    target,
    resources,
    session,
    actions: createSessionActions({
      resources,
      session,
      current: createCurrentClient(() => target, () => connection),
    }),
    guard: { mark() {} },
    choosePermissionAuto: () => Promise.resolve(),
    prefs: () => DEFAULT_PREFS,
  });
  const inbox = resources.inbox(target.sidecarId);
  let revision = 0;
  const publish = (value: EntityState) =>
    inbox.receive({
      t: "inbox.entities",
      generation: "one",
      entityRevision: ++revision,
      live: true,
      entities: { [`${value.kind}:${value.id}`]: value },
    });
  const { attention } = connection;
  const after = <T>(read: () => T, change: () => void): T => {
    change();
    flush();
    return read();
  };
  const dock = (change: () => void) => after(ports.permissionDock!, change);
  const questions = (change: () => void) => after(ports.questions, change);
  try {
    inbox.receive({ t: "welcome" } as ServerFrame);
    inbox.receive({
      t: "inbox.snapshot",
      generation: "one",
      revision,
      inbox: {
        tasks: [],
        projects: [],
        pathTemplates: [],
        seen: {},
        finishes: {},
        entities: { [`session:${sessionID}`]: entity([]) },
      },
    });
    const empty = dock(() => {});
    assertEquals(empty, {});

    const shown = dock(() => {
      attention.receive({ op: "permission.upsert", request: permission });
      publish(entity([permission.id]));
    });
    assertEquals(shown.request?.id, permission.id);
    assertStrictEquals(
      dock(() => publish(entity([permission.id], 1))),
      shown,
      "other facts of the session changed",
    );

    const first = questions(() =>
      attention.receive({ op: "question.upsert", request: question("a") })
    );
    assertEquals(first.map(({ id }) => id), ["a"]);
    assertStrictEquals(ports.permissionDock!(), shown, "a question arrived");
    const second = questions(() =>
      attention.receive({ op: "question.upsert", request: question("b") })
    );
    assertEquals(second.map(({ id }) => id), ["a", "b"]);
    assertNotStrictEquals(second, first);
    assertStrictEquals(second[0], first[0]);

    const held = dock(() =>
      attention.receive({
        op: "permission.remove",
        requestID: permission.id,
        sessionID,
      })
    );
    assertEquals(Object.keys(held), ["held"]);
    assertStrictEquals(held.held, shown.request);
    assertStrictEquals(
      dock(() => publish(entity([permission.id]))),
      held,
      "still held after another publication",
    );
    assertStrictEquals(dock(() => publish(entity([]))), empty);
  } finally {
    resources.stop();
  }
}

if (import.meta.main) {
  createRoot((dispose) => {
    try {
      verifyDockIdentity();
    } finally {
      dispose();
    }
  });
} else {
  Deno.test("unchanged request docks keep their object identity in Solid", async () => {
    // Solid's memos are reactive only in its browser build.
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--allow-env=COMPANION_CENSUS",
        "--conditions=browser",
        import.meta.filename!,
      ],
    }).output();
    assertEquals(result.code, 0, new TextDecoder().decode(result.stderr));
  });
}
