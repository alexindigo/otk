// SPDX-License-Identifier: LGPL-3.0-only
import {
  type AdapterEvent,
  type AdapterProjection,
  createAdapterReducer,
  createStartScope,
  type RequestID,
  type RequestOffer,
  type SessionID,
  type SessionSummary,
  type TaskFact,
  type TaskID,
  type TurnID,
  type WatchID,
  type WorkspaceRef,
} from "../mod.ts";
import {
  changedAfter,
  eventKey,
  eventSession,
  requestKey,
  sessionKey,
  stamp,
  taskKey,
} from "../watermarks.ts";

const token = "current";
const s = "s" as SessionID;
const r = "r" as RequestID;
const t = "t" as TaskID;
const home = "/home" as WorkspaceRef;

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function session(
  id: SessionID,
  title?: string,
  workspace?: WorkspaceRef,
): SessionSummary {
  return {
    id,
    title,
    workspace,
    activity: { activeTurnIDs: [], authority: "live", work: "none" },
  };
}

function request(
  id: RequestID,
  extra: Partial<Pick<RequestOffer, "lifetime" | "runtimeID">> = {},
): RequestOffer {
  return {
    id,
    sessionID: s,
    kind: "question",
    title: "Which one?",
    fields: [],
    automation: "human-only",
    lifetime: "durable",
    ...extra,
  };
}

function task(id: TaskID, extra: Partial<TaskFact> = {}): TaskFact {
  return {
    id,
    sessionID: s,
    title: "Task",
    status: "running",
    lifetime: "durable",
    ...extra,
  };
}

const reducer = createAdapterReducer(token);

/** Folds events with the sequences 1, 2, ... into one start's state. */
function after(...events: AdapterEvent[]): AdapterProjection {
  return events.reduce(
    (state, event) =>
      reducer.reduce(state, { startToken: token, seq: state.seq + 1, event }),
    reducer.initial,
  );
}

const upsert = (value: SessionSummary): AdapterEvent => ({
  type: "session.upsert",
  session: value,
});
const asked = (value: RequestOffer): AdapterEvent => ({
  type: "request.upsert",
  request: value,
});
const began = (value: TaskFact): AdapterEvent => ({
  type: "task.upsert",
  task: value,
});
const removed: AdapterEvent = { type: "session.remove", sessionID: s };
const answered: AdapterEvent = {
  type: "request.resolved",
  sessionID: s,
  requestID: r,
  by: "reply",
};
const taskDone: AdapterEvent = {
  type: "task.ended",
  sessionID: s,
  taskID: t,
  status: "completed",
};
const complete = "complete" as const;

function list(
  state: AdapterProjection,
  asOf: number,
  items: readonly SessionSummary[],
  query?: Parameters<typeof reducer.applySessionsList>[2],
  extra: { nextCursor?: string; authority?: "partial" | "unknown" } = {},
) {
  return reducer.applySessionsList(state, token, query, {
    items,
    authority: complete,
    asOf,
    ...extra,
  });
}

function pending(
  state: AdapterProjection,
  asOf: number,
  items: readonly RequestOffer[],
) {
  return reducer.applyRequestInventory(state, token, s, {
    items,
    authority: complete,
    asOf,
  });
}

function tasks(
  state: AdapterProjection,
  asOf: number,
  items: readonly TaskFact[],
) {
  return reducer.applyTaskInventory(state, token, s, {
    items,
    authority: complete,
    asOf,
  });
}

Deno.test("a stale pull cannot bring back a removed session or what it held", () => {
  const state = after(
    upsert(session(s)),
    asked(request(r)),
    began(task(t)),
    removed,
  );
  const unseen = "unseen" as RequestID;
  expect(!list(state, 3, [session(s)]).sessions.has(s), "Stale list won");
  const got = reducer.applySessionGet(state, token, s, {
    session: session(s),
    authority: "live",
    asOf: 3,
  });
  expect(!got.sessions.has(s), "Stale get won");
  const requests = pending(state, 3, [request(r), request(unseen)]);
  expect(!requests.requests.get(s)?.size, "Stale request came back");
  expect(
    !tasks(state, 3, [task(t)]).tasks.get(s)?.size,
    "Stale task came back",
  );
  const options = reducer.applyOptionsList(state, token, s, {
    options: [],
    asOf: 3,
  });
  expect(!options.options.has(s), "Stale options came back");
  const restored = reducer.reduce(state, {
    startToken: token,
    seq: 5,
    event: upsert(session(s)),
  });
  expect(
    !pending(restored, 3, [request(r)]).requests.get(s)?.size,
    "A returned session made its old request pending again",
  );
  expect(
    list(state, 4, [session(s)]).sessions.has(s),
    "A pull made after the removal was ignored",
  );
});

Deno.test("a stale inventory leaves a resolved request resolved; a newer one reopens it", () => {
  const state = after(asked(request(r)), answered);
  const stale = pending(state, 1, [request(r)]);
  expect(
    !stale.requests.get(s)?.has(r) && stale.resolvedRequests.get(s)?.has(r),
    "Stale inventory reopened the request",
  );
  const absent = pending(state, 2, []);
  expect(
    absent.resolvedRequests.get(s)?.get(r)?.by === "reply",
    "An inventory of pending requests dropped a resolved one",
  );
  const newer = pending(state, 2, [request(r)]);
  expect(
    newer.requests.get(s)?.has(r) && !newer.resolvedRequests.get(s)?.has(r),
    "The native side could not reopen the request",
  );
});

Deno.test("a pending request missing from a complete inventory is lost, not gone", () => {
  const state = after(asked(request(r)));
  const lost = pending(state, 1, []);
  const ended = lost.resolvedRequests.get(s)?.get(r);
  expect(
    !lost.requests.get(s)?.has(r) && ended?.by === "lost" &&
      ended.reason === "absent-from-inventory" && ended.request?.id === r,
    "The missing request is not visible as lost",
  );
  expect(
    pending(lost, 2, []).resolvedRequests.get(s)?.get(r) === ended,
    "A second inventory without it changed how it ended",
  );
  const next = (event: AdapterEvent) =>
    reducer.reduce(lost, { startToken: token, seq: lost.seq + 1, event });
  const told = next(answered).resolvedRequests.get(s)?.get(r);
  expect(
    told?.by === "reply" && told.reason === undefined &&
      told.request?.id === r,
    "A later event did not say how the lost request ended",
  );
  for (
    const [how, back] of [
      ["listed", pending(lost, 2, [request(r)])],
      ["offered", next(asked(request(r)))],
    ] as const
  ) {
    expect(
      back.requests.get(s)?.has(r) && !back.resolvedRequests.get(s)?.has(r),
      `A lost request that was ${how} again is not pending`,
    );
  }
});

Deno.test("an incomplete or stale inventory loses no request", () => {
  const state = after(asked(request(r)));
  const cases = [["partial", 1], ["unknown", 1], [complete, 0]] as const;
  for (const [authority, asOf] of cases) {
    const inventory = { items: [], authority, asOf };
    const next = reducer.applyRequestInventory(state, token, s, inventory);
    expect(
      next.requests.get(s)?.has(r) && !next.resolvedRequests.get(s)?.has(r),
      `An inventory (${authority}, as of ${asOf}) lost a pending request`,
    );
  }
});

Deno.test("a stale inventory cannot bring back an ended task, even an unknown one", () => {
  for (
    const events of [[began(task(t)), taskDone], [upsert(session(s)), taskDone]]
  ) {
    const status = tasks(after(...events), 1, [task(t)]).tasks.get(s)?.get(t)
      ?.status;
    expect(status !== "running", "Stale inventory restarted the task");
  }
  const newer = tasks(after(began(task(t)), taskDone), 2, [task(t)]);
  expect(
    newer.tasks.get(s)?.get(t)?.status === "running",
    "A newer inventory was ignored",
  );
});

Deno.test("what an event settles along the way is newer than a stale pull", () => {
  const callback = request(r, { lifetime: "callback", runtimeID: "old" });
  const running = task(t, { lifetime: "runtime", runtimeID: "old" });
  const restarted = after(asked(callback), began(running), {
    type: "runtime.restarted",
    scope: "instance",
    previousRuntimeID: "old",
    runtimeID: "new",
  });
  expect(
    !pending(restarted, 2, [callback]).requests.get(s)?.has(r) &&
      tasks(restarted, 2, [running]).tasks.get(s)?.get(t)?.status ===
        "interrupted",
    "A pull from before the restart undid it",
  );
  const other = "other" as RequestID;
  expect(
    !pending(restarted, 3, [{ ...callback, id: other }]).requests.get(s)?.size,
    "A pull revived a callback of the retired runtime",
  );
  const turnID = "turn" as TurnID;
  const owned = task(t, { lifetime: "turn", turnID });
  const settled = after(began(owned), {
    type: "turn.ended",
    sessionID: s,
    turnID,
    outcome: "completed",
    resumable: false,
  });
  expect(
    tasks(settled, 1, [owned]).tasks.get(s)?.get(t)?.status === "completed",
    "A stale pull reopened a task its turn had settled",
  );
  const message = request(r, { lifetime: "message" });
  const rewritten = after(asked(message), {
    type: "transcript.invalid",
    sessionID: s,
    reason: "revert",
    historyRevision: "next",
  });
  expect(
    !pending(rewritten, 1, [message]).requests.get(s)?.has(r),
    "A stale pull revived a request of rewritten history",
  );
});

Deno.test("a stale pull cannot overwrite newer state, from an event or a pull", () => {
  const state = after(upsert(session(s, "old")), upsert(session(s, "new")));
  const title = (next: AdapterProjection) => next.sessions.get(s)?.title;
  expect(title(list(state, 1, [session(s, "stale")])) === "new", "Event lost");
  const pulled = list(state, 5, [session(s, "pulled")]);
  expect(title(pulled) === "pulled", "A newer pull was ignored");
  expect(
    title(list(pulled, 4, [session(s, "stale")])) === "pulled",
    "An older pull overwrote a newer one",
  );
  const gone = pending(after(asked(request(r))), 5, []);
  expect(!gone.requests.get(s)?.has(r), "A complete inventory removed nothing");
  expect(
    !pending(gone, 4, [request(r)]).requests.get(s)?.has(r),
    "An older pull brought back what a newer one had removed",
  );
});

Deno.test("absence removes only what a complete list covers", () => {
  const away = "away" as SessionID;
  const state = after(
    upsert(session(s, "here", home)),
    upsert(session(away, "away", "/away" as WorkspaceRef)),
  );
  const left = (
    ...parameters: [
      Parameters<typeof list>[3]?,
      Parameters<typeof list>[4]?,
    ]
  ) => [...list(state, 2, [], ...parameters).sessions.keys()].join();
  const all = "s,away";
  expect(left() === "", "A complete list of everything removed nothing");
  expect(left({ workspace: home }) === "away", "Wrong directory was removed");
  expect(left({ cursor: "2" }) === all, "The last page removed a session");
  expect(left({ changedSince: 1 }) === all, "A change list removed a session");
  expect(left({}, { nextCursor: "2" }) === all, "A page removed a session");
  expect(left({}, { authority: "partial" }) === all, "A partial list removed");
  expect(left({}, { authority: "unknown" }) === all, "A failed list removed");
  expect(
    [...list(state, 1, []).sessions.keys()].join() === "away",
    "A list removed a session that appeared after it",
  );
  const added = list(state, 2, [session("page" as SessionID)], { cursor: "2" });
  expect(added.sessions.size === 3, "A page did not add its session");
  const open = after(asked(request(r)), began(task(t)));
  for (const authority of ["partial", "unknown"] as const) {
    const inventory = { items: [], authority, asOf: 9 };
    expect(
      reducer.applyRequestInventory(open, token, s, inventory).requests.get(s)
        ?.has(r) &&
        reducer.applyTaskInventory(open, token, s, inventory).tasks.get(s)
          ?.has(t),
      `A ${authority} inventory removed an entity`,
    );
  }
  const elsewhere = reducer.applyRequestInventory(open, token, away, {
    items: [],
    authority: complete,
    asOf: 9,
  });
  expect(
    elsewhere.requests.get(s)?.has(r),
    "Another session's list removed it",
  );
  expect(!tasks(open, 2, []).tasks.get(s)?.has(t), "Complete absence was kept");
});

Deno.test("a list keeps a session it leaves out when anything newer named it", () => {
  const state = after(upsert(session(s)), {
    type: "transcript.reset",
    sessionID: s,
    watchID: "w" as WatchID,
    messages: [],
    coverage: "complete",
    consistency: "cut",
    historyRevision: "1",
  });
  const kept = list(state, 1, []);
  expect(
    kept.sessions.has(s) && kept.transcripts.has(s),
    "A stale list removed a session with a newer transcript",
  );
  expect(!list(state, 2, []).transcripts.has(s), "The transcript was kept");
});

Deno.test("a session read as missing is removed only by a live answer", () => {
  const state = after(upsert(session(s)));
  const missing = (authority: "live" | "cached" | "unknown", asOf = 1) =>
    !reducer.applySessionGet(state, token, s, {
      session: null,
      authority,
      asOf,
    }).sessions.has(s);
  expect(missing("live"), "A live answer did not remove the session");
  expect(!missing("live", 0), "A stale answer removed the session");
  expect(!missing("cached") && !missing("unknown"), "A guess removed it");
});

Deno.test("options and quota follow the same watermark", () => {
  const option = { key: "model", label: "Model", kind: "text" };
  const window = { id: "day", label: "Day" };
  const state = after({
    type: "options.updated",
    sessionID: s,
    options: [option],
  }, { type: "quota.updated", windows: [window] });
  const options = (asOf: number) =>
    reducer.applyOptionsList(state, token, s, { options: [], asOf })
      .options.get(s)?.length;
  const quota = (asOf: number) =>
    reducer.applyQuotaList(state, token, { windows: [], asOf }).quota.length;
  expect(options(0) === 1 && options(1) === 0, "Options ignored the watermark");
  expect(quota(1) === 1 && quota(2) === 0, "Quota ignored the watermark");
});

Deno.test("a pull from an earlier start is ignored, and a new start knows no marks", () => {
  const old = after(upsert(session(s)), asked(request(r)), removed);
  const next = createAdapterReducer("next");
  expect(
    next.initial.watermarks.entities.size === 0 &&
      next.initial.watermarks.sessions.size === 0,
    "A new start kept marks",
  );
  const asOf = 0;
  const authority = complete;
  const late = [
    next.applySessionsList(next.initial, token, undefined, {
      items: [session(s)],
      authority,
      asOf,
    }),
    next.applySessionGet(next.initial, token, s, {
      session: session(s),
      authority: "live",
      asOf,
    }),
    next.applyRequestInventory(next.initial, token, s, {
      items: [request(r)],
      authority,
      asOf,
    }),
    next.applyTaskInventory(next.initial, token, s, {
      items: [task(t)],
      authority,
      asOf,
    }),
    next.applyOptionsList(next.initial, token, s, { options: [], asOf }),
    next.applyQuotaList(next.initial, token, { windows: [], asOf }),
  ];
  expect(
    late.every((state) => state === next.initial),
    "A pull from an earlier start changed the new one",
  );
  expect(!list(old, asOf, [session(s)]).sessions.has(s), "Old mark was lost");
  expect(
    next.applySessionsList(next.initial, "next", undefined, {
      items: [session(s)],
      authority,
      asOf,
    }).sessions.has(s),
    "A mark of the old start blocked the new one",
  );
});

Deno.test("a change during a native read is not masked by the pull", async () => {
  let state = reducer.initial;
  const scope = createStartScope((entry) => {
    state = reducer.reduce(state, entry);
  });
  scope.begin(token);
  scope.sink.emit(asked(request(r)));
  const answer = Promise.withResolvers<readonly RequestOffer[]>();
  async function pull() {
    const asOf = scope.sink.seq;
    return { items: await answer.promise, authority: complete, asOf };
  }
  const reading = pull();
  scope.sink.emit(answered);
  answer.resolve([request(r)]);
  state = reducer.applyRequestInventory(state, token, s, await reading);
  expect(
    !state.requests.get(s)?.has(r) && state.resolvedRequests.get(s)?.has(r),
    "The answer read before the change masked it",
  );
});

Deno.test("events name their entity and session", () => {
  const cases: [AdapterEvent, string | undefined, SessionID | undefined][] = [
    [upsert(session(s)), "session:s", s],
    [removed, "session:s", s],
    [asked(request(r)), "request:r", s],
    [answered, "request:r", s],
    [began(task(t)), "task:t", s],
    [taskDone, "task:t", s],
    [{ type: "options.updated", options: [] }, "options:", undefined],
    [{ type: "quota.updated", windows: [] }, "quota", undefined],
    [
      {
        type: "runtime.restarted",
        scope: { sessionID: s },
        runtimeID: "new",
      },
      undefined,
      s,
    ],
    [
      { type: "runtime.restarted", scope: "instance", runtimeID: "new" },
      undefined,
      undefined,
    ],
    [{ type: "status", state: "connected" }, undefined, undefined],
  ];
  for (const [event, key, id] of cases) {
    expect(
      eventKey(event) === key && eventSession(event) === id,
      `${event.type} named ${eventKey(event)} in ${eventSession(event)}`,
    );
  }
});

Deno.test("stamping marks every changed entity and never lowers a mark", () => {
  const before = after(asked(request(r)), began(task(t)));
  const changed = stamp(before, { ...before, requests: new Map() }, 7, {});
  expect(
    changedAfter(changed, requestKey(r), 6) &&
      !changedAfter(changed, requestKey(r), 7) &&
      !changedAfter(changed, taskKey(t), 2) &&
      changed.watermarks.sessions.get(s) === 7,
    "Only the changed request and its session should be marked",
  );
  const lower = stamp(changed, changed, 3, {
    keys: [requestKey(r), sessionKey(s), undefined],
    sessionID: s,
  });
  expect(
    changedAfter(lower, requestKey(r), 6) &&
      changedAfter(lower, sessionKey(s), 2) &&
      lower.watermarks.sessions.get(s) === 7,
    "A mark went backwards",
  );
});
