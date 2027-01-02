// SPDX-License-Identifier: LGPL-3.0-only
import { promptPost } from "../native-operation.ts";
import {
  isSessionNotFound,
  V2NativeError as HarnessError,
  V2OperationFailure as OperationFailure,
} from "../native-failures.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { ActionOperation } from "../native-operation.ts";
import {
  settledEffectTag,
  V2Client,
  V2HttpFailure,
  V2MissingSession,
} from "../client.ts";
const service = {
  endpoint: { url: "http://127.0.0.1:42" },
  version: "2.2.6",
  pid: 42,
};

Deno.test("settled effect tag prefers the SDK and falls back only to captured HTTP evidence", () => {
  assertEquals(settledEffectTag(undefined, undefined), undefined);
  assertEquals(
    settledEffectTag({}, { _tag: "InboxConflictError" }),
    "InboxConflictError",
  );
  assertEquals(settledEffectTag({ _tag: "SDK" }, { _tag: "HTTP" }), "SDK");
});

for (const tag of ["InboxConflictError", "UnlistedConflictError"]) {
  Deno.test(`captured HTTP conflict ${tag} respects the exact settled allow-list`, async () => {
    const client = new V2Client(
      service,
      1000,
      new AbortController().signal,
      () =>
        Promise.resolve(
          Response.json({ _tag: tag, message: "conflict" }, { status: 409 }),
        ),
    );
    try {
      const effect = () =>
        client.effect(
          (api) =>
            api.session.inbox.cancel({
              sessionID: "ses_root",
              inboxID: "msg_target",
            }),
          undefined,
          ["InboxConflictError"],
        );
      if (tag === "InboxConflictError") assertEquals(await effect(), undefined);
      else {
        const error = await assertRejects(effect, OperationFailure);
        assertEquals(error.outcome, "rejected");
      }
    } finally {
      await client.join();
    }
  });
}

for (
  const [label, message, reason] of [
    [
      "retains a tagged reason",
      "This model is not available in the project.",
      "This model is not available in the project.",
    ],
    [
      "redacts credentials",
      "authorization: Bearer fixture-secret",
      "The native reason contains credential data and is not shown",
    ],
  ] as const
) {
  Deno.test(`V2 SDK rejection without an HTTP response ${label}`, async () => {
    const signal = new AbortController().signal;
    const client = new V2Client(service, 1000, signal);
    const cause = Object.assign(new Error(message), {
      _tag: "InvalidRequestError",
    });
    const call = () =>
      Promise.reject(new Error("private SDK context", { cause }));
    try {
      for (
        const rejection of [
          () => client.effect(call),
          () => client.read(call, signal, "interactive"),
        ]
      ) {
        const failure = await assertRejects(rejection, OperationFailure);
        assertEquals(failure.outcome, "rejected");
        assertEquals(failure.facts?.reason, reason);
      }
    } finally {
      await client.join();
    }
  });
}

Deno.test("V2 effect diagnostics retain HTTP status/ref and native settled tags independently of certainty", async () => {
  const client = new V2Client(
    service,
    1000,
    new AbortController().signal,
    () =>
      Promise.resolve(
        Response.json({
          name: "ProxyFailure",
          data: { message: "Unavailable", ref: "proxy-ref" },
        }, { status: 503 }),
      ),
  );
  const error = await assertRejects(
    () =>
      client.effect((api) =>
        api.session.shell({ sessionID: "ses_one", command: "true" })
      ),
    OperationFailure,
  );
  assertEquals(error.outcome, "unknown");
  let cause: unknown = error;
  while (
    cause && typeof cause === "object" && !(cause instanceof V2HttpFailure)
  ) cause = Reflect.get(cause, "cause");
  assertEquals(cause instanceof V2HttpFailure && cause.status, 503);
  assertEquals(cause instanceof V2HttpFailure && cause.detail.ref, "proxy-ref");
  const settled = new V2Client(
    service,
    1000,
    new AbortController().signal,
    () =>
      Promise.resolve(
        Response.json({ _tag: "FormNotFoundError", message: "Settled" }, {
          status: 404,
        }),
      ),
  );
  assertEquals(
    await settled.effect(
      (api) =>
        api.session.form.cancel({ sessionID: "ses_one", formID: "form_one" }),
      undefined,
      ["FormNotFoundError"],
    ),
    undefined,
  );
});

Deno.test("V2 finite reads retain the shared native permission through SDK body settlement and release late grants", async () => {
  const owner = new AbortController(),
    grant = Promise.withResolvers<() => void>(),
    result = Promise.withResolvers<number>();
  let releases = 0, entered = false;
  const client = new V2Client(
    service,
    1000,
    owner.signal,
    fetch,
    () => grant.promise,
  );
  const reading = client.read(
    () => {
      entered = true;
      return result.promise;
    },
    undefined,
    "interactive",
  );
  await Promise.resolve();
  assertEquals(entered, false);
  grant.resolve(() => {
    releases++;
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(entered, true);
  assertEquals(releases, 0);
  result.resolve(42);
  assertEquals(await reading, 42);
  assertEquals(releases, 1);
  const late = Promise.withResolvers<() => void>(),
    cancel = new AbortController();
  const waiting = new V2Client(
    service,
    1000,
    cancel.signal,
    fetch,
    () => late.promise,
  );
  let dispatched = false;
  const pending = waiting.read(
    () => {
      dispatched = true;
      return Promise.resolve(0);
    },
    undefined,
    "interactive",
  );
  const rejected = assertRejects(() => pending, DOMException, "retired");
  cancel.abort(new DOMException("retired", "AbortError"));
  late.resolve(() => {
    releases++;
  });
  await rejected;
  assertEquals(dispatched, false);
  assertEquals(releases, 2);
});

Deno.test("V2 effect HTTP provenance tolerates non-record error bodies", async () => {
  for (const body of [null, [], "unknown"]) {
    const client = new V2Client(
      service,
      1000,
      new AbortController().signal,
      () => Promise.resolve(Response.json(body, { status: 503 })),
    );
    const failure = await assertRejects(
      () =>
        client.effect((api) =>
          api.session.shell({ sessionID: "ses_one", command: "true" })
        ),
      OperationFailure,
    );
    assertEquals(
      failure.cause instanceof V2HttpFailure && failure.cause.status,
      503,
    );
  }
});

Deno.test("V2 effects fence every exchange, do not expire at finite-read deadlines, and classify lost outcomes without replay", async () => {
  let fences = 0, calls = 0;
  const operation: ActionOperation = {
    signal: new AbortController().signal,
    key: { key: "key" },
    progress() {},
    beforeEffect: () => {
      fences++;
      return Promise.resolve();
    },
    checkpoint: () => Promise.resolve(),
    wait: (pending) => pending,
  };
  const owner = new V2Client(
    service,
    1,
    new AbortController().signal,
    async (_input, options) => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      options?.signal?.throwIfAborted();
      return new Response(null, { status: 204 });
    },
  );
  await owner.effect(
    (api) => api.session.update({ sessionID: "ses_one", title: "One" }),
    operation,
  );
  await owner.effect(
    (api) => api.session.update({ sessionID: "ses_one", archived: true }),
    operation,
  );
  await owner.settled("ses_one", operation);
  assertEquals(
    [fences, calls],
    [2, 3],
    "wait observes settlement and is not a second mutation",
  );
  const lost = new V2Client(service, 1, new AbortController().signal, () => {
    calls++;
    return Promise.reject(new TypeError("lost response"));
  });
  const unknown = await assertRejects(
    () =>
      lost.effect(
        (api) => api.session.revert.clear({ sessionID: "ses_one" }),
        operation,
      ),
    OperationFailure,
  );
  assertEquals(unknown.outcome, "unknown");
  assertEquals([fences, calls], [3, 4]);
  const busy = new V2Client(
    service,
    1,
    new AbortController().signal,
    () =>
      Promise.resolve(
        Response.json({ _tag: "BusyError", sessionID: "ses_one" }, {
          status: 409,
        }),
      ),
  );
  const rejected = await assertRejects(
    () =>
      busy.effect((api) =>
        api.session.revert.stage({
          sessionID: "ses_one",
          messageID: "msg_one",
          files: false,
        }), operation),
    OperationFailure,
  );
  assertEquals(rejected.outcome, "rejected");
});

Deno.test("V2 finite-read owner classifies missing, authentication and unavailable SDK errors", async () => {
  const read = (fetcher: typeof fetch) => {
    const client = new V2Client(
      service,
      1000,
      new AbortController().signal,
      fetcher,
    );
    return client.read(
      (api) => api.session.get({ sessionID: "ses_missing" }),
      undefined,
      "interactive",
    );
  };
  const missing = await assertRejects(
    () =>
      read(() =>
        Promise.resolve(
          Response.json({
            _tag: "SessionNotFoundError",
            message: "Session not found: ses_missing",
          }, { status: 404 }),
        )
      ),
    V2MissingSession,
  );
  assertEquals(missing.message.includes("ses_missing"), false);
  // Native's missing-session verdict is marked for the Session Directory.
  assertEquals(isSessionNotFound(missing), true);
  await assertRejects(
    () =>
      read(() =>
        Promise.resolve(
          Response.json(
            { _tag: "UnauthorizedError", message: "native detail" },
            { status: 401 },
          ),
        )
      ),
    HarnessError,
    "401",
  );
  await assertRejects(
    () =>
      read(() =>
        Promise.resolve(new Response("Unauthorized", { status: 401 }))
      ),
    HarnessError,
    "401",
  );
  const unavailable = await assertRejects(
    () => read(() => Promise.reject(new TypeError("connection refused"))),
    OperationFailure,
  );
  assertEquals([unavailable.outcome, unavailable.code], [
    "unavailable",
    "native.unavailable",
  ]);
});

Deno.test("V2 native busy rejections retain their neutral reason across session effects", async () => {
  const client = new V2Client(
    service,
    1000,
    new AbortController().signal,
    () =>
      Promise.resolve(Response.json({
        _tag: "SessionBusyError",
        sessionID: "ses_private",
        message: "Session is busy: ses_private",
      }, { status: 409 })),
  );
  const actions = [
    () =>
      client.effect((api) =>
        api.session.revert.stage({
          sessionID: "ses_private",
          messageID: "msg_one",
          files: false,
        })
      ),
    () =>
      client.effect((api) =>
        api.session.revert.clear({ sessionID: "ses_private" })
      ),
    () =>
      client.effect((api) =>
        api.session.revert.commit({ sessionID: "ses_private" })
      ),
  ];
  for (const action of actions) {
    const error = await assertRejects(action, OperationFailure);
    assertEquals([error.outcome, error.code], ["rejected", "session.busy"]);
  }
});

Deno.test("V2 worker cancellation joins the real exchange before releasing native permission", async () => {
  const owner = new AbortController(),
    entered = Promise.withResolvers<void>(),
    body = Promise.withResolvers<number>();
  let releases = 0, settled = false;
  const wait = <T>(value: Promise<T>, join = false): Promise<T> => {
    if (join) return value;
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(owner.signal.reason);
      owner.signal.addEventListener("abort", abort, { once: true });
      value.then(resolve, reject).finally(() =>
        owner.signal.removeEventListener("abort", abort)
      );
      if (owner.signal.aborted) abort();
    });
  };
  const client = new V2Client(
    service,
    1000,
    owner.signal,
    fetch,
    () => Promise.resolve(() => releases++),
    wait,
  );
  const reading = client.read(
    () => {
      entered.resolve();
      return body.promise;
    },
    undefined,
    "interactive",
  );
  const rejected = assertRejects(() => reading, DOMException, "retired");
  void reading.then(() => {
    settled = true;
  }, () => {
    settled = true;
  });
  await entered.promise;
  owner.abort(new DOMException("retired", "AbortError"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    assertEquals(releases, 0);
    assertEquals(settled, false);
  } finally {
    body.resolve(42);
    await rejected;
  }
  assertEquals(releases, 1);
});

Deno.test("V2 read cancellation reaches the SDK without caller-specific transport wiring", async () => {
  const owner = new AbortController(), caller = new AbortController();
  const entered = Promise.withResolvers<void>();
  let aborted = false;
  const client = new V2Client(
    service,
    1000,
    owner.signal,
    (_input, options) =>
      new Promise((_resolve, reject) => {
        entered.resolve();
        options!.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(options!.signal!.reason);
        }, { once: true });
      }),
  );
  const reading = client.read(
    (api) => api.session.get({ sessionID: "ses_one" }),
    caller.signal,
    "interactive",
  );
  const rejected = assertRejects(() => reading, DOMException, "cancelled");
  await entered.promise;
  caller.abort(new DOMException("cancelled", "AbortError"));
  await rejected;
  assertEquals(aborted, true);
});

Deno.test("V2 read deadlines remain unavailable, while late lifecycle continuations stay cancelled", async () => {
  const owner = new AbortController();
  const client = new V2Client(
    service,
    5,
    owner.signal,
    (_input, options) =>
      new Promise((_resolve, reject) => {
        options!.signal!.addEventListener(
          "abort",
          () => reject(options!.signal!.reason),
          { once: true },
        );
      }),
  );
  const failure = await assertRejects(
    () =>
      client.read(
        (api) => api.session.get({ sessionID: "ses_one" }),
        undefined,
        "interactive",
      ),
    OperationFailure,
  );
  assertEquals(failure.outcome, "unavailable");
  const gate = Promise.withResolvers<number>();
  const pending = client.read(() => gate.promise, undefined, "interactive");
  const cancelled = assertRejects(() => pending, DOMException, "retired");
  owner.abort(new DOMException("retired", "AbortError"));
  gate.resolve(42);
  await cancelled;
});

Deno.test("V2 generation loss keeps dispatched mutations unknown and queued work unavailable without replay", async () => {
  const generation = new AbortController(), lifetime = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const client = new V2Client(
    service,
    1000,
    generation.signal,
    async () => {
      calls++;
      entered.resolve();
      await release.promise;
      return new Response(null, { status: 204 });
    },
    undefined,
    undefined,
    lifetime.signal,
  );
  const mutate = () =>
    client.sequence(
      "ses_one",
      () =>
        client.effect((api) =>
          api.session.update({ sessionID: "ses_one", title: "One" })
        ),
    );
  const first = assertRejects(mutate, OperationFailure);
  await entered.promise;
  const queued = assertRejects(mutate, OperationFailure);
  generation.abort(new TypeError("error reading a body from connection"));
  release.resolve();
  assertEquals((await first).outcome, "unknown");
  assertEquals((await queued).outcome, "unavailable");
  const read = await assertRejects(
    () => client.read(() => Promise.resolve(42), undefined, "interactive"),
    OperationFailure,
  );
  assertEquals(read.outcome, "unavailable");
  const effect = await assertRejects(mutate, OperationFailure);
  assertEquals(effect.outcome, "unavailable");
  assertEquals(
    calls,
    1,
    "neither queued work nor uncertain delivery is replayed",
  );
  await client.join();
});

Deno.test("V2 generation loss during the effect fence is unavailable and never dispatches", async () => {
  const generation = new AbortController(), lifetime = new AbortController();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const client = new V2Client(
    service,
    1000,
    generation.signal,
    () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 204 }));
    },
    undefined,
    undefined,
    lifetime.signal,
  );
  const operation: ActionOperation = {
    signal: new AbortController().signal,
    key: { key: "key" },
    progress() {},
    beforeEffect: () => {
      entered.resolve();
      return release.promise;
    },
    checkpoint: () => Promise.resolve(),
  };
  const rejected = assertRejects(
    () =>
      client.effect(
        (api) => api.session.update({ sessionID: "ses_one", title: "One" }),
        operation,
      ),
    OperationFailure,
  );
  await entered.promise;
  generation.abort(new TypeError("error reading a body from connection"));
  release.resolve();
  assertEquals((await rejected).outcome, "unavailable");
  assertEquals(calls, 0);
  await client.join();
});

Deno.test("V2 last prompt check can read native state without dispatching the prompt or reentering its hook", async () => {
  const signal = new AbortController().signal;
  let reads = 0, checks = 0, attempts = 0;
  const client = new V2Client(service, 1000, signal, () => {
    reads++;
    return Promise.resolve(Response.json({}));
  });
  const operation = {
    signal,
    key: { key: "key" },
    progress() {
      attempts++;
    },
    beforeEffect: () => Promise.resolve(),
    async beforePrompt() {
      checks++;
      assertEquals(checks, 1);
      await client.read((api) => api.session.active(), signal, "control");
      throw new OperationFailure(
        "rejected",
        "revert.boundary-changed",
        undefined,
      );
    },
    checkpoint: () => Promise.resolve(),
  };
  const failure = await assertRejects(
    () =>
      client.effect(
        (api) => api.session.update({ sessionID: "ses_one", title: "One" }),
        promptPost(operation),
      ),
    OperationFailure,
  );
  assertEquals(failure.code, "revert.boundary-changed");
  assertEquals([reads, checks, attempts], [1, 1, 0]);
  await client.join();
});

Deno.test("V2 boundedEffect aborts unresponsive effects at its deadline without aborting client or operation signals", async () => {
  const clientSignal = new AbortController().signal;
  const opSignal = new AbortController().signal;
  let aborted = false;
  const client = new V2Client(
    service,
    1000,
    clientSignal,
    (_input, options) =>
      new Promise<Response>((_resolve, reject) => {
        options!.signal!.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(options!.signal!.reason);
          },
          { once: true },
        );
      }),
  );
  const operation: ActionOperation = {
    signal: opSignal,
    key: { key: "key" },
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
  };
  const failure = await assertRejects(
    () =>
      client.boundedEffect(
        (api) => api.session.background({ sessionID: "ses_one" }),
        25,
        operation,
      ),
    OperationFailure,
  );
  assertEquals(failure.outcome, "unknown");
  assertEquals(aborted, true);
  assertEquals(clientSignal.aborted, false);
  assertEquals(opSignal.aborted, false);
  await client.join();
});

Deno.test("V2 client read and wake classify HTTP 403 and SDK ForbiddenError as authentication", async () => {
  const signal = new AbortController().signal;
  const read403Client = new V2Client(
    service,
    1000,
    signal,
    () =>
      Promise.resolve(
        Response.json(
          { _tag: "ForbiddenError", message: "forbidden detail" },
          { status: 403 },
        ),
      ),
  );
  try {
    const err = await assertRejects(
      () =>
        read403Client.read(
          (api) => api.session.get({ sessionID: "ses_one" }),
          undefined,
          "interactive",
        ),
      HarnessError,
      "403",
    );
    assertEquals(err.code, "authentication");
    assertEquals(err.facts.status, 403);
  } finally {
    await read403Client.join();
  }

  const sdkForbiddenClient = new V2Client(service, 1000, signal);
  try {
    const cause = Object.assign(new Error("sdk forbidden"), {
      _tag: "ForbiddenError",
    });
    const err = await assertRejects(
      () =>
        sdkForbiddenClient.read(
          () => Promise.reject(new Error("sdk context", { cause })),
          undefined,
          "interactive",
        ),
      HarnessError,
      "403",
    );
    assertEquals(err.code, "authentication");
    assertEquals(err.facts.status, 403);
  } finally {
    await sdkForbiddenClient.join();
  }

  const wake403Client = new V2Client(
    service,
    1000,
    signal,
    () =>
      Promise.resolve(
        Response.json({ message: "forbidden wake" }, { status: 403 }),
      ),
  );
  try {
    const err = await assertRejects(
      () => wake403Client.postOptionalSessionWake("ses_one"),
      HarnessError,
      "403",
    );
    assertEquals(err.code, "authentication");
    assertEquals(err.facts.status, 403);
  } finally {
    await wake403Client.join();
  }
});
