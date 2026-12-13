// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { BoundaryIdle } from "../boundary-idle.ts";
import { Client, HttpFailure, NativeRequestFailure } from "../client.ts";
import { isV1Busy409, restore, revert } from "../revert.ts";

type RevertSession = Awaited<ReturnType<Parameters<typeof revert>[2]>>;
type RevertOperation = NonNullable<
  Parameters<ReturnType<typeof revert>["revert"]>[2]
>;

const cfg = {
  url: "http://fixture",
  username: "",
  password: "",
  db: "",
  heartbeattimeout: 25,
  reconnectmax: 30,
  requestms: 1000,
};

const session: RevertSession = {
  id: "opcv1-ses_1",
  title: "Session",
  directory: "/repo",
  projectID: "p",
  archived: false,
  time: { created: 1, updated: 2 },
};

const directory = {
  resolve: () => Promise.resolve("/repo"),
  cached: () => "/repo",
  validate: () => Promise.resolve([]),
};

function makeOperation(signal: AbortSignal): RevertOperation {
  return {
    signal,
    key: { key: "k", clientID: "c", window: "w" },
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    wait: (value) => value,
  };
}

Deno.test("boundary idle remembers an edge crossing the rejected stage response", async () => {
  const owner = new AbortController();
  const observation = new BoundaryIdle(owner.signal);
  observation.observe();
  const attempt = observation.edge;
  observation.observe();
  await observation.wait(attempt, new AbortController().signal);
  const next = observation.edge;
  const order: string[] = [];
  const waiting = observation.wait(next, new AbortController().signal).then(
    () => order.push("ready"),
  );
  await Promise.resolve();
  order.push("idle");
  observation.observe();
  await waiting;
  assertEquals(order, ["idle", "ready"]);
});

Deno.test("boundary idle wait is cancelled by the request or the owning generation", async () => {
  const owner = new AbortController(), operation = new AbortController();
  const observation = new BoundaryIdle(owner.signal);
  const waiting = observation.wait(observation.edge, operation.signal);
  operation.abort();
  await assertRejects(() => waiting, DOMException);
  const replaced = observation.wait(
    observation.edge,
    new AbortController().signal,
  );
  owner.abort();
  observation.observe();
  await assertRejects(() => replaced, DOMException);
});

Deno.test("isV1Busy409 matches only typed HTTP 409 session.busy rejections", () => {
  const busy409 = new NativeRequestFailure(
    "rejected",
    new HttpFailure(409, { message: "busy", kind: "SessionBusyError" }),
    "session.busy",
  );
  const busy500 = new NativeRequestFailure(
    "rejected",
    new HttpFailure(500, { message: "busy", kind: "SessionBusyError" }),
    "session.busy",
  );
  const other409 = new NativeRequestFailure(
    "rejected",
    new HttpFailure(409, { message: "conflict", kind: "ConflictError" }),
    "native.rejected",
  );
  const unknown = new NativeRequestFailure(
    "unknown",
    new Error("lost"),
    "native.unknown",
  );
  assertEquals(isV1Busy409(busy409), true);
  assertEquals(isV1Busy409(busy500), false);
  assertEquals(isV1Busy409(other409), false);
  assertEquals(isV1Busy409(unknown), false);
});

Deno.test("V1 revert and restore wait for BoundaryIdle on 409 session.busy and retry once idle", async () => {
  for (const mode of ["revert", "restore"] as const) {
    const owner = new AbortController();
    const idle = new BoundaryIdle(owner.signal);
    let closed = 0;
    const calls: string[] = [];
    const busyHit = Promise.withResolvers<void>();
    const client = new Client(cfg, (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (calls.length === 1) {
        busyHit.resolve();
        return Promise.resolve(
          Response.json(
            { _tag: "SessionBusyError", message: "Session is busy" },
            { status: 409 },
          ),
        );
      }
      return Promise.resolve(Response.json(true));
    });
    const observe = () => ({ idle, close: () => closed++ });
    const pending = mode === "revert"
      ? revert(client, directory, () => Promise.resolve(session), observe)
        .revert(
          session.id,
          "msg_1",
          makeOperation(new AbortController().signal),
        )
      : restore(client, directory, () => Promise.resolve(session), observe)
        .restore(session.id, makeOperation(new AbortController().signal));
    await busyHit.promise;
    await Promise.resolve();
    assertEquals(calls.length, 1);
    idle.observe();
    assertEquals(await pending, session);
    assertEquals(calls, [
      `/session/ses_1/${mode === "revert" ? "revert" : "unrevert"}`,
      `/session/ses_1/${mode === "revert" ? "revert" : "unrevert"}`,
    ]);
    assertEquals(closed, 1);
  }
});

Deno.test("V1 revert cancels busy wait via AbortSignal and surfaces non-busy errors immediately", async () => {
  const owner = new AbortController();
  const idle = new BoundaryIdle(owner.signal);
  let closed = 0;
  const waitingIdle = Promise.withResolvers<void>();
  let calls = 0;
  const busyClient = new Client(cfg, () => {
    calls++;
    return Promise.resolve(
      Response.json(
        { _tag: "SessionBusyError", message: "Session is busy" },
        { status: 409 },
      ),
    );
  });
  const op = new AbortController();
  const wait = idle.wait.bind(idle);
  idle.wait = (after, signal) => {
    waitingIdle.resolve();
    return wait(after, signal);
  };
  const pending = revert(
    busyClient,
    directory,
    () => Promise.resolve(session),
    () => ({ idle, close: () => closed++ }),
  ).revert(session.id, "msg_1", makeOperation(op.signal));
  await waitingIdle.promise;
  op.abort(new DOMException("cancelled", "AbortError"));
  await assertRejects(() => pending, DOMException);
  assertEquals(calls, 1);
  assertEquals(closed, 1);

  let nonBusyCalls = 0;
  const failClient = new Client(cfg, () => {
    nonBusyCalls++;
    return Promise.resolve(
      Response.json(
        { _tag: "MessageNotFoundError", message: "missing" },
        { status: 404 },
      ),
    );
  });
  const failure = await assertRejects(
    () =>
      revert(
        failClient,
        directory,
        () => Promise.resolve(session),
        () => ({ idle, close: () => closed++ }),
      ).revert(
        session.id,
        "msg_missing",
        makeOperation(new AbortController().signal),
      ),
    NativeRequestFailure,
  );
  assertEquals(failure.code, "resource.missing");
  assertEquals(nonBusyCalls, 1);
  assertEquals(closed, 2);
});
