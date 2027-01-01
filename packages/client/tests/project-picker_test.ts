// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert";
import * as client from "@otk/client";
import type { StateFactory, StateStore } from "@otk/client";
import type { RpcParams } from "@otk/protocol";

type Added = { directory: string; otkProjectID?: string };

function setup(factory?: StateFactory) {
  let connection = { sidecarId: "first", key: 1, connected: true };
  const requests: {
    id: string;
    signal: AbortSignal;
    result: ReturnType<typeof Promise.withResolvers<string[]>>;
  }[] = [];
  const additions: {
    id: string;
    params: RpcParams<"projects.add">;
    result: ReturnType<typeof Promise.withResolvers<Added>>;
  }[] = [];
  const assignments: {
    id: string;
    params: RpcParams<"programs.assign">;
    result: ReturnType<typeof Promise.withResolvers<void>>;
  }[] = [];
  const assignmentStarted = Promise.withResolvers<void>();
  const opened: { sidecarId: string; directory: string }[] = [];
  let closed = 0;
  const owner = client.createProjectPicker({
    connection: () => connection,
    scan: (id, signal) => {
      const result = Promise.withResolvers<string[]>();
      requests.push({ id, signal, result });
      return result.promise;
    },
    add: (id, params) => {
      const result = Promise.withResolvers<Added>();
      additions.push({ id, params, result });
      return result.promise;
    },
    assign: (id, params) => {
      const result = Promise.withResolvers<void>();
      assignments.push({ id, params, result });
      assignmentStarted.resolve();
      return result.promise;
    },
    open: (project) => {
      opened.push(project);
    },
    close: () => {
      closed++;
    },
    factory,
  });
  return {
    owner,
    requests,
    additions,
    assignments,
    assignmentStarted: assignmentStarted.promise,
    opened,
    closed: () => closed,
    connection: (value: typeof connection) => {
      connection = value;
    },
  };
}

Deno.test("project picker invalidates every scan field on disconnect and joins the replacement connection", async () => {
  const f = setup();
  try {
    f.owner.connect();
    const old = f.owner.refresh();
    await Promise.resolve();
    assertEquals(f.requests.length, 1);
    assertEquals(f.owner.state.loading, true);
    f.connection({ sidecarId: "first", key: 1, connected: false });
    f.owner.connect();
    assertEquals(f.owner.state, {
      connected: false,
      paths: [],
      loading: false,
      error: "",
    });
    assertEquals(f.requests[0].signal.aborted, true);
    await f.owner.ready();
    f.connection({ sidecarId: "first", key: 2, connected: true });
    const ready = f.owner.ready();
    await Promise.resolve();
    assertEquals(f.requests.length, 2);
    f.requests[1].result.resolve(["/fresh"]);
    await ready;
    f.requests[0].result.resolve(["/stale"]);
    await old;
    assertEquals(f.owner.state, {
      connected: true,
      paths: ["/fresh"],
      loading: false,
      error: "",
    });
  } finally {
    f.owner.dispose();
  }
});

Deno.test("project picker owns server and welcome identity, current failures and explicit retry", async () => {
  const f = setup();
  try {
    const first = f.owner.refresh();
    await Promise.resolve();
    f.connection({ sidecarId: "second", key: 1, connected: true });
    f.owner.connect();
    const second = f.owner.ready();
    await Promise.resolve();
    assertEquals(f.requests.map((request) => request.id), ["first", "second"]);
    f.requests[0].result.reject(new Error("retired failure"));
    await first;
    assertEquals(f.owner.state.error, "");
    f.requests[1].result.reject(new Error("scan failed"));
    await second;
    assertEquals(f.owner.state, {
      connected: true,
      paths: [],
      loading: false,
      error: f.owner.state.error,
    });
    assertEquals(
      f.owner.state.error && f.owner.state.error.failure?.reason,
      "OTK has no further details",
    );
    await f.owner.ready();
    assertEquals(
      f.requests.length,
      2,
      "Readiness must not retry a failed scan",
    );
    const retry = f.owner.refresh();
    await Promise.resolve();
    f.requests[2].result.resolve(["/retry"]);
    await retry;
    assertEquals(f.owner.state.paths, ["/retry"]);
    assertEquals(f.owner.state.error, "");
    // A coalesced reconnect may retain the same connected status. Its welcome
    // version must still invalidate the previous directory catalog.
    f.connection({ sidecarId: "second", key: 2, connected: true });
    f.owner.connect();
    assertEquals(f.owner.state.paths, []);
    const reconnected = f.owner.ready();
    await Promise.resolve();
    assertEquals(f.requests.length, 4);
    f.requests[3].result.resolve(["/reconnected"]);
    await reconnected;
    assertEquals(f.owner.state.paths, ["/reconnected"]);
  } finally {
    f.owner.dispose();
  }
});

Deno.test("project picker reserves in-flight work before notifying reentrant consumers", async () => {
  const f = setup();
  let joined: Promise<void> | undefined;
  const release = f.owner.subscribe((state) => {
    if (state.loading && !joined) joined = f.owner.refresh();
  });
  try {
    const ready = f.owner.ready();
    await Promise.resolve();
    assertEquals(f.requests.length, 1);
    f.requests[0].result.resolve(["/shared"]);
    await Promise.all([ready, joined]);
    assertEquals(f.owner.state.paths, ["/shared"]);
  } finally {
    release();
    f.owner.dispose();
  }
});

Deno.test("project picker reads current state with deferred publication and fences disposal through late settlement", async () => {
  const publications: (() => void)[] = [];
  const factory: StateFactory = <T extends object>(
    initial: T,
  ): StateStore<T> => {
    const queued = structuredClone(initial);
    return {
      state: initial,
      update(change) {
        change(queued);
        publications.push(() => Object.assign(initial, queued));
      },
      reconcile(target, value) {
        Object.assign(target, value);
      },
      subscribe: () => () => {},
    };
  };
  const f = setup(factory);
  const work = f.owner.refresh();
  await Promise.resolve();
  assertEquals(f.owner.state.loading, true);
  const ready = f.owner.ready();
  f.owner.dispose();
  await ready;
  const state = structuredClone(f.owner.state), count = publications.length;
  f.requests[0].result.reject(new Error("late disposed failure"));
  await work;
  assertEquals(f.owner.state, state);
  assertEquals(publications.length, count);
  await f.owner.refresh();
  assertEquals(f.requests.length, 1);
  for (const publish of publications) publish();
  assertEquals(f.owner.state, state);
});

Deno.test("project addition captures its server and normalized path and shares duplicate submissions", async () => {
  const f = setup();
  try {
    const work = f.owner.add({ sidecarId: "first", directory: "  /chosen  " });
    const duplicate = f.owner.add({ sidecarId: "first", directory: "/chosen" });
    assertStrictEquals(work, duplicate);
    await Promise.resolve();
    f.connection({ sidecarId: "second", key: 1, connected: true });
    assertEquals(
      f.additions.map(({ id, params }) => ({
        id,
        directory: params.directory,
      })),
      [{
        id: "first",
        directory: "/chosen",
      }],
    );
    assertEquals(f.opened, []);
    assertEquals(f.closed(), 0);
    f.additions[0].result.resolve({ directory: "/canonical/chosen" });
    await work;
    assertEquals(f.opened, [{
      sidecarId: "first",
      directory: "/canonical/chosen",
    }]);
    assertEquals(f.closed(), 1);
  } finally {
    f.owner.dispose();
  }
});

Deno.test("project addition propagates failure, permits retry and cannot navigate or close after disposal", async () => {
  const f = setup();
  const input = { sidecarId: "first", directory: "/chosen" };
  const failed = f.owner.add(input),
    rejection = assertRejects(() => failed, Error, "add failed");
  await Promise.resolve();
  f.additions[0].result.reject(new Error("add failed"));
  await rejection;
  assertEquals(f.opened, []);
  assertEquals(f.closed(), 0);
  const retry = f.owner.add(input);
  await Promise.resolve();
  assertEquals(f.additions.length, 2);
  f.owner.dispose();
  f.additions[1].result.resolve({ directory: "/chosen" });
  await retry;
  assertEquals(f.opened, []);
  assertEquals(f.closed(), 0);
});

Deno.test("project directory preview uses the first configured template and trims the input name", () => {
  assertEquals(client.projectBaseTemplate(["/fixed"]), undefined);
  const template = client.projectBaseTemplate([
    "/fixed",
    "~/Projects/{project}/",
    "/other/{project}",
  ]);
  assertEquals(template, "~/Projects/{project}/");
  assertEquals(
    client.previewProjectDirectory(template!, "  release-$&  "),
    "~/Projects/release-$&",
  );
});

Deno.test("named project addition assigns the saved project ID on the captured server before opening", async () => {
  const f = setup();
  try {
    const intent = {
      sidecarId: "first",
      name: "  release  ",
      create: true,
      programID: "chosen",
    };
    const work = f.owner.add(intent);
    const rejection = assertRejects(
      () => f.owner.add({ ...intent, programID: "other" }),
      Error,
      "already in progress",
    );
    await Promise.resolve();
    f.connection({ sidecarId: "second", key: 2, connected: true });
    assertEquals(f.additions[0]?.id, "first");
    assertEquals(f.additions[0]?.params, { name: "  release  ", create: true });
    f.additions[0].result.resolve({
      directory: "/canonical/release",
      otkProjectID: "otk-release",
    });
    await f.assignmentStarted;
    assertEquals(f.assignments[0]?.id, "first");
    assertEquals(f.assignments[0]?.params, {
      project: "otk-release",
      program: "chosen",
    });
    assertEquals(f.opened, []);
    assertEquals(f.closed(), 0);
    f.assignments[0].result.resolve();
    await Promise.all([work, rejection]);
    assertEquals(f.opened, [{
      sidecarId: "first",
      directory: "/canonical/release",
    }]);
    assertEquals(f.closed(), 1);
  } finally {
    f.owner.dispose();
  }
});

Deno.test("addedProjectRecord extracts a complete ProjectRecord only when required fields are present", () => {
  assertEquals(
    client.addedProjectRecord({
      directory: "/home/user/Projects/_distribution",
      added: true,
      inactive: false,
      lastVisit: 1234,
    }),
    {
      directory: "/home/user/Projects/_distribution",
      added: true,
      inactive: false,
      lastVisit: 1234,
    },
  );
  assertEquals(
    client.addedProjectRecord({
      directory: "/home/user/Projects/_distribution",
      added: true,
      inactive: true,
      lastVisit: 1234,
      inactiveAt: 5678,
    }),
    {
      directory: "/home/user/Projects/_distribution",
      added: true,
      inactive: true,
      lastVisit: 1234,
      inactiveAt: 5678,
    },
  );
  assertEquals(
    client.addedProjectRecord({
      directory: "/home/user/Projects/_distribution",
    }),
    undefined,
  );
});

Deno.test("project picker admits committed ProjectRecord after assign and before open for leading-underscore projects", async () => {
  const events: string[] = [];
  const admitted: {
    sidecarId: string;
    project: import("@otk/protocol").ProjectRecord;
  }[] = [];
  const owner = client.createProjectPicker({
    connection: () => ({ sidecarId: "local", key: 1, connected: true }),
    scan: () => Promise.resolve([]),
    add: (_id, params) => {
      events.push(`add:${params.name ?? params.directory}`);
      return Promise.resolve({
        directory: "/home/user/Projects/_distribution",
        otkProjectID: "otk-distribution",
        added: true,
        inactive: false,
        lastVisit: 9001,
      });
    },
    assign: (_id, params) => {
      events.push(`assign:${params.project}:${params.program}`);
      return Promise.resolve();
    },
    admit: (sidecarId, project) => {
      events.push(`admit:${project.directory}`);
      admitted.push({ sidecarId, project });
    },
    open: (project) => {
      events.push(`open:${project.directory}`);
    },
    close: () => {
      events.push("close");
    },
  });
  try {
    await owner.add({
      sidecarId: "local",
      name: "_distribution",
      create: true,
      programID: "prog-thrudhame",
    });
    assertEquals(events, [
      "add:_distribution",
      "assign:otk-distribution:prog-thrudhame",
      "admit:/home/user/Projects/_distribution",
      "open:/home/user/Projects/_distribution",
      "close",
    ]);
    assertEquals(admitted, [{
      sidecarId: "local",
      project: {
        directory: "/home/user/Projects/_distribution",
        added: true,
        inactive: false,
        lastVisit: 9001,
      },
    }]);
  } finally {
    owner.dispose();
  }
});

Deno.test("project picker admits committed ProjectRecord without programID and when assign fails after add", async () => {
  const unassignedEvents: string[] = [];
  const unassigned = client.createProjectPicker({
    connection: () => ({ sidecarId: "local", key: 1, connected: true }),
    scan: () => Promise.resolve([]),
    add: () => {
      unassignedEvents.push("add");
      return Promise.resolve({
        directory: "/home/user/Projects/_distribution",
        otkProjectID: "otk-distribution",
        added: true,
        inactive: false,
        lastVisit: 42,
      });
    },
    assign: () => {
      unassignedEvents.push("assign");
      return Promise.resolve();
    },
    admit: (_id, project) => {
      unassignedEvents.push(`admit:${project.directory}`);
    },
    open: (project) => {
      unassignedEvents.push(`open:${project.directory}`);
    },
    close: () => {
      unassignedEvents.push("close");
    },
  });
  try {
    await unassigned.add({
      sidecarId: "local",
      name: "_distribution",
      create: true,
    });
    assertEquals(unassignedEvents, [
      "add",
      "admit:/home/user/Projects/_distribution",
      "open:/home/user/Projects/_distribution",
      "close",
    ]);
  } finally {
    unassigned.dispose();
  }

  const failedAssignEvents: string[] = [];
  const failing = client.createProjectPicker({
    connection: () => ({ sidecarId: "local", key: 1, connected: true }),
    scan: () => Promise.resolve([]),
    add: () => {
      failedAssignEvents.push("add");
      return Promise.resolve({
        directory: "/home/user/Projects/_distribution",
        otkProjectID: "otk-distribution",
        added: true,
        inactive: false,
        lastVisit: 43,
      });
    },
    assign: () => {
      failedAssignEvents.push("assign");
      return Promise.reject(new Error("assign rejected"));
    },
    admit: (_id, project) => {
      failedAssignEvents.push(`admit:${project.directory}`);
    },
    open: () => {
      failedAssignEvents.push("open");
    },
    close: () => {
      failedAssignEvents.push("close");
    },
  });
  try {
    await assertRejects(
      () =>
        failing.add({
          sidecarId: "local",
          name: "_distribution",
          create: true,
          programID: "prog-thrudhame",
        }),
      Error,
      "assign rejected",
    );
    assertEquals(failedAssignEvents, [
      "add",
      "assign",
      "admit:/home/user/Projects/_distribution",
    ]);
  } finally {
    failing.dispose();
  }
});
