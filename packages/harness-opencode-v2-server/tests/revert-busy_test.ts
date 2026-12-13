// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { V2Client } from "../client.ts";
import { isNativeBusy409, sessionActions } from "../session-actions.ts";

type RevertOperation = NonNullable<
  Parameters<
    NonNullable<ReturnType<typeof sessionActions>["revert"]>["revert"]
  >[
    2
  ]
>;

const service = {
  endpoint: { url: "http://fixture" },
  version: "2.2.6",
  pid: 1,
};

function nativeSession(revert?: { messageID: string; files: never[] }) {
  return {
    id: "ses_1",
    slug: "ses_1",
    projectID: "proj_1",
    location: { directory: "/repo" },
    title: "Session",
    version: "2.2.6",
    time: { created: 1, updated: 2, busy: 1, idle: 3 },
    ...(revert ? { revert } : {}),
  };
}

function makeOperation(
  signal: AbortSignal,
  waits?: number[],
): RevertOperation {
  return {
    signal,
    key: { key: "k", clientID: "c", window: "w" },
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    wait: async (value) => {
      waits?.push(1);
      return await value;
    },
  };
}

Deno.test("isNativeBusy409 matches only typed HTTP 409 SessionBusyError", async () => {
  const capture = async (body: unknown, status: number) => {
    const client = new V2Client(
      service,
      1000,
      new AbortController().signal,
      () => Promise.resolve(Response.json(body, { status })),
    );
    return await assertRejects(() =>
      client.effect((api) =>
        api.session.revert.stage({
          sessionID: "ses_1",
          messageID: "msg_1",
          files: false,
        })
      )
    );
  };
  assertEquals(
    isNativeBusy409(
      await capture({ _tag: "SessionBusyError", message: "busy" }, 409),
    ),
    true,
  );
  assertEquals(
    isNativeBusy409(
      await capture({ _tag: "SessionBusyError", message: "busy" }, 500),
    ),
    false,
  );
  assertEquals(
    isNativeBusy409(
      await capture({ _tag: "ConflictError", message: "conflict" }, 409),
    ),
    false,
  );
  assertEquals(
    isNativeBusy409(await capture({ message: "down" }, 503)),
    false,
  );
});

Deno.test("V2 revert stage waits for native idle on 409 SessionBusyError and retries once idle", async () => {
  const calls: string[] = [];
  const waitStarted = Promise.withResolvers<void>();
  const idle = Promise.withResolvers<void>();
  let stageCalls = 0;
  const client = new V2Client(
    service,
    1000,
    new AbortController().signal,
    async (request) => {
      const url = new URL(
        request instanceof Request ? request.url : String(request),
      );
      const path = url.pathname;
      calls.push(path);
      if (path === "/api/session/ses_1/revert/stage") {
        stageCalls++;
        if (stageCalls === 1) {
          return Response.json(
            { _tag: "SessionBusyError", message: "Session is busy" },
            { status: 409 },
          );
        }
        return Response.json({ data: { messageID: "msg_1", files: [] } });
      }
      if (path === "/api/experimental/session/ses_1/wait") {
        waitStarted.resolve();
        await idle.promise;
        return new Response(null, { status: 204 });
      }
      if (path === "/api/session/ses_1") {
        return Response.json({
          data: nativeSession({ messageID: "msg_1", files: [] }),
        });
      }
      if (path.startsWith("/api/session/ses_1/message")) {
        return Response.json({
          data: [{
            id: "msg_1",
            sessionID: "ses_1",
            type: "user",
            text: "hello",
            time: { created: 1 },
          }],
          cursor: {},
        });
      }
      return Response.json({ message: `unexpected ${path}` }, { status: 500 });
    },
  );
  const actions = sessionActions({
    client: () => client,
    observeResult: () => () => Promise.resolve(),
    removed: () => Promise.resolve(),
  });
  const waits: number[] = [];
  const pending = actions.revert!.revert(
    "opcv2-ses_1",
    "msg_1",
    makeOperation(new AbortController().signal, waits),
  );
  await waitStarted.promise;
  // Releasing client.sequence while waiting allows another session command to run.
  let sequenced = false;
  await client.sequence("ses_1", () => {
    sequenced = true;
    return Promise.resolve();
  });
  assertEquals(sequenced, true);
  assertEquals(stageCalls, 1);
  idle.resolve();
  const result = await pending;
  assertEquals(result.revert?.boundaryID, "msg_1");
  assertEquals(stageCalls, 2);
  assertEquals(calls.filter((p) => p.endsWith("/wait")).length, 1);
  assertEquals(waits.length > 0, true);
});

Deno.test("V2 restore clear waits for native idle on 409 SessionBusyError and retries once idle", async () => {
  const waitStarted = Promise.withResolvers<void>();
  const idle = Promise.withResolvers<void>();
  let clearCalls = 0, cleared = false;
  const client = new V2Client(
    service,
    1000,
    new AbortController().signal,
    async (request) => {
      const path = new URL(
        request instanceof Request ? request.url : String(request),
      ).pathname;
      if (path === "/api/session/ses_1") {
        return Response.json({
          data: cleared
            ? {
              ...nativeSession(),
              time: { created: 1, updated: 4, busy: 3, idle: 4 },
            }
            : nativeSession({ messageID: "msg_1", files: [] }),
        });
      }
      if (path.startsWith("/api/session/ses_1/message")) {
        return Response.json({ data: [], cursor: {} });
      }
      if (path === "/api/session/ses_1/revert") {
        clearCalls++;
        if (clearCalls === 1) {
          return Response.json(
            { _tag: "SessionBusyError", message: "Session is busy" },
            { status: 409 },
          );
        }
        cleared = true;
        return new Response(null, { status: 204 });
      }
      if (path === "/api/experimental/session/ses_1/wait") {
        if (!cleared) {
          waitStarted.resolve();
          await idle.promise;
        }
        return new Response(null, { status: 204 });
      }
      return Response.json({ message: `unexpected ${path}` }, { status: 500 });
    },
  );
  const actions = sessionActions({
    client: () => client,
    observeResult: () => () => Promise.resolve(),
    removed: () => Promise.resolve(),
  });
  const pending = actions.restore!.restore(
    "opcv2-ses_1",
    makeOperation(new AbortController().signal),
  );
  await waitStarted.promise;
  assertEquals(clearCalls, 1);
  idle.resolve();
  const result = await pending;
  assertEquals(result.revert, undefined);
  assertEquals(clearCalls, 2);
});

Deno.test("V2 revert cancels native idle wait via AbortSignal and surfaces non-busy errors immediately", async () => {
  const waitStarted = Promise.withResolvers<void>();
  let stageCalls = 0, waitAborted = false;
  const busyClient = new V2Client(
    service,
    1000,
    new AbortController().signal,
    (request, init) => {
      const path = new URL(
        request instanceof Request ? request.url : String(request),
      ).pathname;
      if (path === "/api/session/ses_1/revert/stage") {
        stageCalls++;
        return Promise.resolve(
          Response.json(
            { _tag: "SessionBusyError", message: "Session is busy" },
            { status: 409 },
          ),
        );
      }
      if (path === "/api/experimental/session/ses_1/wait") {
        waitStarted.resolve();
        const signal = init?.signal ??
          (request instanceof Request ? request.signal : undefined);
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            waitAborted = true;
            reject(signal?.reason ?? new DOMException("aborted", "AbortError"));
          };
          if (signal?.aborted) onAbort();
          else signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
      return Promise.resolve(Response.json({}, { status: 500 }));
    },
  );
  const op = new AbortController();
  const pending = sessionActions({
    client: () => busyClient,
    observeResult: () => () => Promise.resolve(),
    removed: () => Promise.resolve(),
  }).revert!.revert("opcv2-ses_1", "msg_1", makeOperation(op.signal));
  await waitStarted.promise;
  op.abort(new DOMException("cancelled", "AbortError"));
  await assertRejects(() => pending);
  assertEquals(stageCalls, 1);
  assertEquals(waitAborted, true);

  let nonBusyCalls = 0, waitCalls = 0;
  const failClient = new V2Client(
    service,
    1000,
    new AbortController().signal,
    (request) => {
      const path = new URL(
        request instanceof Request ? request.url : String(request),
      ).pathname;
      if (path.endsWith("/wait")) waitCalls++;
      nonBusyCalls++;
      return Promise.resolve(
        Response.json(
          { _tag: "MessageNotFoundError", message: "missing" },
          { status: 404 },
        ),
      );
    },
  );
  const error = await assertRejects(
    () =>
      sessionActions({
        client: () => failClient,
        observeResult: () => () => Promise.resolve(),
        removed: () => Promise.resolve(),
      }).revert!.revert(
        "opcv2-ses_1",
        "msg_missing",
        makeOperation(new AbortController().signal),
      ),
  );
  assertEquals(
    [
      Reflect.get(error as object, "outcome"),
      Reflect.get(error as object, "code"),
    ],
    ["rejected", "native.rejected"],
  );
  assertEquals(nonBusyCalls, 1);
  assertEquals(waitCalls, 0);
});
