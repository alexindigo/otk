// SPDX-License-Identifier: LGPL-3.0-only
import { standardPermissionOptions } from "../../../tests/fixtures/permission-options.ts";
import { assertEquals, assertRejects } from "@std/assert";
import {
  requestDisclosureIdentity,
  RequestLifetimes,
  requestRefusal,
  surfaceRequest,
} from "../request-lifetime.ts";
import {
  createDisclosures,
  permissionActivityDisclosureScope,
} from "../disclosure.ts";
import { createQuestionForm } from "../question-form.ts";
import { createForm } from "../forms.ts";
import { createState, type StateFactory } from "../state.ts";
import type {
  FormRequest,
  PermissionRequest,
  QuestionRequest,
} from "@otk/protocol";

Deno.test("native handoff keeps a displayed request, not a retained draft or new ask", () => {
  const owner = new RequestLifetimes();
  const next = { ...permission, id: "next" };
  owner.restore([[`permission:${next.id}`, {
    id: next.id,
    kind: "permission",
    state: "pending",
    permission: next,
    draft: "Not evidence",
  }]]);
  owner.receive({ op: "permission.upsert", request: permission });
  const pick = (previous: PermissionRequest | undefined, ready: boolean) =>
    surfaceRequest(
      owner.permissions(),
      previous,
      true,
      () => ready,
      () => true,
    );
  assertEquals(pick(undefined, false), []);
  assertEquals(pick(undefined, true), [permission]);
  owner.receive({ op: "permission.upsert", request: next });
  assertEquals(pick(permission, false), [permission]);
  // Evidence can go stale before the readiness frame reaches the browser.
  assertEquals(
    surfaceRequest(
      owner.permissions(),
      permission,
      true,
      () => true,
      () => undefined,
    ),
    [permission],
  );
  assertEquals(
    surfaceRequest(
      owner.permissions(),
      undefined,
      true,
      () => true,
      () => undefined,
    ),
    [],
  );
  // An in-flight reply keeps the displayed identity even after native
  // retirement reaches evidence (offered false), never admits a new one.
  const sendingPick = (
    previous: PermissionRequest | undefined,
    inFlight: boolean,
  ) =>
    surfaceRequest(
      owner.permissions(),
      previous,
      true,
      () => true,
      () => false,
      () => false,
      ({ id }) => inFlight && id === permission.id,
    );
  assertEquals(sendingPick(permission, true), [permission]);
  assertEquals(sendingPick(permission, false), []);
  assertEquals(sendingPick(undefined, true), []);
  owner.receive({
    op: "permission.remove",
    requestID: permission.id,
    sessionID: permission.sessionID,
  });
  // Retirement settles custody: a removed lifetime is no longer a candidate.
  assertEquals(sendingPick(permission, true), []);
  assertEquals(pick(permission, false), []);
  assertEquals(pick(permission, true), [next]);
});

Deno.test("a restored question holds its draft without blocking until native confirms it", () => {
  const before = new RequestLifetimes();
  before.receive({ op: "question.upsert", request: question });
  before.draft("question", question.id, "Unsubmitted answer");
  const after = new RequestLifetimes();
  after.restore(before.snapshot());
  assertEquals(after.questions(), []);
  assertEquals(after.get("question", question.id)?.draft, "Unsubmitted answer");
  after.receive({ op: "question.upsert", request: question });
  assertEquals(after.questions(), [question]);
  assertEquals(after.get("question", question.id)?.draft, "Unsubmitted answer");
});

Deno.test("the exact restored receipt publishes absence without consuming the unconfirmed answer", async () => {
  const before = new RequestLifetimes();
  before.receive({ op: "question.upsert", request: question });
  before.draft("question", question.id, "Keep this input");
  const sent = Promise.withResolvers<null>();
  const intent = { key: "intent", clientID: "client" };
  const pending = before.respond(
    "question",
    question.id,
    "answer",
    () => sent.promise,
    [["Keep this input"]],
    intent,
  );
  const after = new RequestLifetimes();
  after.restore(before.snapshot());
  assertEquals(after.questions(), []);
  const state = {
    method: "question.reply",
    phase: "succeeded",
    connection: "connected",
    seq: 5,
    ref: { ...intent, window: "original-window", id: "attempt" },
  } as const;
  after.receiveReplyResult({ ...state, ref: { ...state.ref, key: "other" } }, {
    state: "resolved-absent",
  });
  assertEquals(after.absentReplies(question.sessionID, () => undefined), []);
  after.receiveReplyResult(state, { state: "resolved-absent" });
  assertEquals(
    after.absentReplies(question.sessionID, () => undefined).map((row) =>
      row.draft
    ),
    ["Keep this input"],
  );
  assertEquals(after.questions(), []);
  assertEquals(after.get("question", question.id)?.replyIntent, undefined);
  sent.resolve(null);
  await pending;
  assertEquals(before.get("question", question.id)?.draft, undefined);
});

Deno.test("request owner publishes sending before dispatch and retains refusal by ID", async function requestResponseLifetime() {
  const owner = new RequestLifetimes();
  const held = Promise.withResolvers<never>();
  const other = { ...permission, id: "other" };
  owner.receive({ op: "permission.upsert", request: permission });
  owner.receive({ op: "permission.upsert", request: other });
  owner.draft("permission", permission.id, "Keep the reason");
  let calls = 0;
  const failure = new Error("Refused");
  const response = owner.respond(
    "permission",
    permission.id,
    "reject",
    function dispatch() {
      calls++;
      assertEquals(
        owner.get("permission", permission.id)?.response?.state,
        "sending",
      );
      assertEquals(
        requestRefusal(owner.get("permission", permission.id)?.response),
        undefined,
      );
      assertEquals(owner.get("permission", other.id)?.response, undefined);
      return held.promise;
    },
  );
  await owner.respond(
    "permission",
    permission.id,
    "reject",
    function duplicate() {
      calls++;
      return Promise.resolve();
    },
  );
  assertEquals(calls, 1);
  held.reject(failure);
  await assertRejects(() => response, Error, "Refused");
  assertEquals(
    owner.get("permission", permission.id)?.response?.state,
    "refused",
  );
  assertEquals(
    requestRefusal(owner.get("permission", permission.id)?.response)?.kind,
    "error",
  );
  assertEquals(owner.get("permission", other.id)?.response, undefined);
  assertEquals(owner.draft("permission", permission.id), "Keep the reason");
});

Deno.test("native retirement wins over a late refusal for the same request", async function staleResponse() {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  const held = Promise.withResolvers<never>();
  const response = owner.respond(
    "question",
    question.id,
    "answer",
    function dispatch() {
      return held.promise;
    },
  );
  owner.receive({
    op: "question.remove",
    requestID: question.id,
    sessionID: question.sessionID,
  });
  held.reject(new Error("Late refusal"));
  await response;
  assertEquals(owner.get("question", question.id)?.state, "settled-remotely");
  assertEquals(owner.get("question", question.id)?.response, undefined);
});

Deno.test("question and form lifetimes stay strictly separate without cross-kind aliasing or synthesis", () => {
  const owner = new RequestLifetimes();
  const a = { ...question, id: "shared-id", sessionID: "a" };
  const b = { ...question, id: "question-b", sessionID: "b" };
  owner.receive({ op: "question.upsert", request: a });
  owner.receive({ op: "question.upsert", request: b });
  owner.draft("question", a.id, "question draft");
  owner.draft("question", b.id, "other owner draft");
  const compatible: FormRequest = {
    id: "form-a",
    questionID: a.id,
    presentation: "question",
    owner: { kind: "session", sessionID: a.sessionID },
    directory: "/shared",
    title: "Question projection",
    fields: [],
  };
  const sameID: FormRequest = {
    ...compatible,
    id: "shared-id",
    questionID: undefined,
    presentation: undefined,
  };
  owner.replace("form", [compatible, sameID]);
  owner.draft("form", sameID.id, "form draft");
  assertEquals(owner.get("form", compatible.id)?.question, undefined);
  assertEquals(owner.get("question", a.id)?.form, undefined);
  assertEquals(owner.draft("question", a.id), "question draft");
  assertEquals(owner.draft("form", sameID.id), "form draft");
  owner.replace("form", []);
  assertEquals(owner.get("form", compatible.id)?.state, "retired");
  assertEquals(owner.get("form", sameID.id)?.state, "retired");
  assertEquals(owner.get("question", a.id)?.state, "pending");
  assertEquals(owner.get("question", b.id)?.state, "pending");
  assertEquals(owner.draft("question", a.id), "question draft");
  assertEquals(owner.draft("question", b.id), "other owner draft");
});

Deno.test("markUnverified hides pending requests on disconnect while preserving drafts, dismissal and reply custody", () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "permission.upsert", request: permission });
  owner.receive({ op: "question.upsert", request: question });
  owner.receive({
    op: "form.upsert",
    request: { ...form, presentation: undefined },
  });
  owner.draft("permission", permission.id, "perm draft");
  owner.draft("question", question.id, "question draft");
  owner.draft("form", form.id, "form draft");
  owner.dismiss("question", question.id);
  let changes = 0;
  owner.subscribe(() => changes++);
  owner.markUnverified();
  assertEquals(changes, 1);
  assertEquals(owner.permissions(), []);
  assertEquals(owner.questions(), []);
  assertEquals(owner.forms(), []);
  assertEquals(owner.draft("permission", permission.id), "perm draft");
  assertEquals(owner.draft("question", question.id), "question draft");
  assertEquals(owner.draft("form", form.id), "form draft");
  assertEquals(owner.get("question", question.id)?.dismissed, true);
  // Idempotent when already unverified.
  owner.markUnverified();
  assertEquals(changes, 1);
  // Re-verification restores pending state without losing drafts or dismissal.
  owner.receive({ op: "permission.upsert", request: permission });
  owner.receive({ op: "question.upsert", request: question });
  owner.receive({
    op: "form.upsert",
    request: { ...form, presentation: undefined },
  });
  assertEquals(owner.permissions(), [permission]);
  assertEquals(owner.questions(), [question]);
  assertEquals(owner.questions(undefined, undefined, true), []);
  assertEquals(owner.forms().map((item) => item.id), [form.id]);
  assertEquals(owner.draft("form", form.id), "form draft");
});

Deno.test("form.reply and form.cancel forward intent and reconcile restored reply results", async () => {
  for (
    const [action, method] of [
      ["reply", "form.reply"],
      ["cancel", "form.cancel"],
    ] as const
  ) {
    const owner = new RequestLifetimes();
    const standalone: FormRequest = { ...form, presentation: undefined };
    owner.receive({ op: "form.upsert", request: standalone });
    owner.draft("form", standalone.id, {
      review: false,
      step: 0,
      drafts: {
        q0: { choice: { picked: [], own: "keep form text", ownChosen: true } },
      },
    });
    const sent = Promise.withResolvers<null>();
    const intent = { key: `${action}-intent`, clientID: "client" };
    const pending = owner.dispatch(
      action === "reply"
        ? { kind: "form", requestID: standalone.id, answer: { q0: "yes" } }
        : { kind: "form", requestID: standalone.id, message: "no" },
      { call: () => sent.promise as never },
      { intent },
    );
    assertEquals(
      owner.get("form", standalone.id)?.replyIntent?.key,
      intent.key,
    );
    const restored = new RequestLifetimes();
    restored.restore(owner.snapshot());
    assertEquals(restored.forms(), []);
    const state = {
      method,
      phase: "succeeded",
      connection: "connected",
      seq: 2,
      ref: { ...intent, window: "w", id: "op" },
    } as const;
    restored.receiveReplyResult(state, { state: "resolved-absent" });
    assertEquals(
      restored.absentReplies("parent", entry).map((row) => row.form?.id),
      [standalone.id],
    );
    assertEquals(restored.get("form", standalone.id)?.replyIntent, undefined);

    const succeeded = new RequestLifetimes();
    succeeded.restore(owner.snapshot());
    succeeded.receiveReplyResult(state, null);
    assertEquals(
      succeeded.get("form", standalone.id)?.state,
      "settled-locally",
    );
    assertEquals(succeeded.get("form", standalone.id)?.draft, undefined);

    const failed = new RequestLifetimes();
    failed.restore(owner.snapshot());
    failed.receiveReplyResult({ ...state, phase: "failed" });
    assertEquals(failed.get("form", standalone.id)?.replyIntent, undefined);
    assertEquals(failed.get("form", standalone.id)?.response, undefined);

    sent.resolve(null);
    await pending;
  }
});

Deno.test("only the retired request loses its retained fold choices", async () => {
  const folds = createDisclosures({});
  const owner = (server: string) =>
    new RequestLifetimes(undefined, (scope) => folds.retire({ scope }), server);
  const a = owner("left"), b = owner("right");
  const form: FormRequest = {
    id: "location-request",
    owner: { kind: "location", directory: "/project" },
    directory: "/project",
    title: "Form",
    fields: [],
  };
  for (const server of [a, b]) {
    server.receive({ op: "question.upsert", request: question });
    server.receive({ op: "permission.upsert", request: permission });
    server.receive({ op: "form.upsert", request: form });
  }
  const left = requestDisclosureIdentity(a.server, "question", question);
  const right = requestDisclosureIdentity(b.server, "question", question);
  const moved = requestDisclosureIdentity(a.server, "question", {
    ...question,
    sessionID: "other",
  });
  const location = requestDisclosureIdentity(a.server, "form", form);
  const live = requestDisclosureIdentity(a.server, "permission", permission);
  const history = {
    scope: permissionActivityDisclosureScope(a.server),
    id: "1",
  };
  await folds.bind("takeover", left).set(false);
  await folds.bind("takeover", right).set(false);
  await folds.bind("takeover", location).set(false);
  await folds.bind("formDecline", location).set(true);
  await folds.bind("permissionScope", live).set(true);
  await folds.bind("permissionActivityScope", history).set(true);
  a.dismiss("question", question.id);
  a.show("question", question.id);
  a.receive({ op: "question.upsert", request: { ...question } });
  assertEquals(folds.bind("takeover", left).open(), false);
  a.receive({
    op: "question.upsert",
    request: { ...question, sessionID: "other" },
  });
  assertEquals(folds.bind("takeover", moved).open(), true);
  assertEquals(folds.bind("takeover", left).open(), true);
  assertEquals(folds.bind("takeover", right).open(), false);
  a.settlement("form", form.id)();
  assertEquals(folds.bind("takeover", location).open(), true);
  assertEquals(folds.bind("formDecline", location).open(), false);
  a.retireSessions((id) => id === permission.sessionID);
  assertEquals(folds.bind("permissionScope", live).open(), false);
  assertEquals(folds.bind("permissionActivityScope", history).open(), true);
});

Deno.test("notification and dock acquire the same scoped permission inventory", async () => {
  const owner = new RequestLifetimes();
  const entry = () => undefined;
  const budget = { replayops: 8, replaybytes: 8192 };
  let reads = 0;
  const load = () => {
    reads++;
    return Promise.resolve([permission]);
  };
  const scope = permission.sessionID;
  const background = owner.readPermissions(scope, entry, load, budget);
  const dock = owner.readPermissions(scope, entry, load, budget);
  assertEquals(await background, [permission]);
  assertEquals(await dock, [permission]);
  assertEquals(await owner.readPermissions(scope, entry, load, budget), [
    permission,
  ]);
  assertEquals(reads, 1);
  owner.resetPermissionScopes();
  assertEquals(await owner.readPermissions(scope, entry, load, budget), [
    permission,
  ]);
  assertEquals(reads, 2);
});

Deno.test("unrelated permission events do not exhaust a scope read", async () => {
  const owner = new RequestLifetimes();
  const held = Promise.withResolvers<PermissionRequest[]>();
  const scope = permission.sessionID;
  let readSignal!: AbortSignal;
  const read = owner.readPermissions(scope, () => ({}), (signal) => {
    readSignal = signal;
    return held.promise;
  }, { replayops: 2, replaybytes: 1024 });
  for (let i = 0; i < 3; i++) {
    const id = `unrelated-${i}`;
    owner.receive({
      op: "permission.upsert",
      request: { ...permission, id, sessionID: "unrelated" },
    });
    owner.receive({
      op: "permission.remove",
      requestID: id,
      sessionID: "unrelated",
    });
  }
  assertEquals(readSignal.aborted, false);
  held.resolve([permission]);
  assertEquals(await read, [permission]);
  assertEquals(owner.permissions(scope), [permission]);
});

Deno.test("a permission replay overflow immediately re-reads the same scope", async () => {
  const owner = new RequestLifetimes();
  const first = Promise.withResolvers<PermissionRequest[]>();
  const recovery = Promise.withResolvers<PermissionRequest[]>();
  const signals: AbortSignal[] = [];
  const scope = permission.sessionID;
  const read = owner.readPermissions(scope, () => undefined, (signal) => {
    signals.push(signal);
    return signals.length === 1 ? first.promise : recovery.promise;
  }, { replayops: 1, replaybytes: 8192 });
  owner.receive({
    op: "permission.upsert",
    request: { ...permission, id: "changes-during-read" },
  });
  owner.receive({
    op: "permission.remove",
    requestID: "changes-during-read",
    sessionID: scope,
  });
  assertEquals(signals.length, 2);
  assertEquals(signals.map((signal) => signal.aborted), [true, false]);
  assertEquals(owner.permissionRecovery(scope)?.kind, "pending");
  first.resolve([]);
  recovery.resolve([permission]);
  assertEquals(await read, [permission]);
  assertEquals(owner.permissions(scope), [permission]);
  assertEquals(owner.permissionRecovery(scope), undefined);
});

Deno.test("unrouted permission traffic leaves a scoped read intact and keeps newer inventory-proven input", async () => {
  const owner = new RequestLifetimes();
  const scope = permission.sessionID;
  const old = { ...permission, sessionID: "child" };
  const live = { ...old, title: "Updated during read" };
  const held = Promise.withResolvers<PermissionRequest[]>();
  const signals: AbortSignal[] = [];
  const read = owner.readPermissions(scope, () => undefined, (signal) => {
    signals.push(signal);
    return held.promise;
  }, { replayops: 1, replaybytes: 8192 });
  owner.receive({ op: "permission.upsert", request: live });
  owner.receive({
    op: "permission.upsert",
    request: { ...old, id: "unrelated", sessionID: "elsewhere" },
  });
  held.resolve([old]);
  assertEquals(await read, [live]);
  assertEquals(signals.map(({ aborted }) => aborted), [false]);
  assertEquals(owner.permissions(scope), [live]);
});

Deno.test("a second permission overflow stays visible and Retry gets a fresh read", async () => {
  const owner = new RequestLifetimes();
  const scope = permission.sessionID;
  const held = Promise.withResolvers<PermissionRequest[]>();
  const fresh = Promise.withResolvers<PermissionRequest[]>();
  const ready = Promise.withResolvers<void>();
  owner.subscribe(() => {
    if (!owner.permissionRecovery(scope) && owner.permissions(scope).length) {
      ready.resolve();
    }
  });
  let reads = 0;
  const interrupted = owner.readPermissions(scope, () => undefined, () => {
    return ++reads < 3 ? held.promise : fresh.promise;
  }, { replayops: 1, replaybytes: 8192 });
  const result = interrupted.catch((error) => error);
  for (let i = 0; i < 4; i++) {
    owner.receive({
      op: "permission.upsert",
      request: { ...permission, id: "changing" },
    });
  }
  assertEquals(reads, 2);
  assertEquals((await result).name, "AbortError");
  const feedback = owner.permissionRecovery(scope);
  assertEquals(feedback?.action?.label, "Retry");
  feedback?.action?.run();
  assertEquals(reads, 3);
  assertEquals(owner.permissionRecovery(scope)?.kind, "pending");
  held.resolve([]);
  fresh.resolve([permission]);
  await ready.promise;
  assertEquals(owner.permissions(scope), [permission]);
});

for (const duringRead of [false, true]) {
  const scenario = duringRead ? "in flight" : "covered";
  Deno.test(`routing into a permission scope re-reads it (${scenario})`, async () => {
    const owner = new RequestLifetimes();
    const scope = permission.sessionID;
    const moved = {
      ...permission,
      id: "helper-permission",
      sessionID: "helper",
      time: 2,
    };
    let helper = permissionEntry(moved.sessionID);
    const entry = (id: string) => id === moved.sessionID ? helper : undefined;
    const first = Promise.withResolvers<PermissionRequest[]>();
    const recovery = Promise.withResolvers<PermissionRequest[]>();
    let calls = 0;
    const read = owner.readPermissions(scope, entry, () => {
      return ++calls === 1 ? first.promise : recovery.promise;
    }, { replayops: 8, replaybytes: 8192 });
    if (!duringRead) {
      first.resolve([permission]);
      await read;
    }
    owner.receive({ op: "permission.upsert", request: moved });
    assertEquals(
      owner.permissions(scope, entry),
      duringRead ? [] : [permission],
    );
    const before = helper;
    helper = { ...helper, parentID: scope };
    owner.observePermissionScopes({
      generation: "index",
      revision: 2,
      baseline: false,
      changes: [{ id: moved.sessionID, before, after: helper }],
    }, entry);
    assertEquals(calls, 2);
    first.resolve([permission]);
    recovery.resolve([permission, moved]);
    const inventory = await owner.readPermissions(scope, entry, () => {
      throw new Error("demand must join recovery, not start another read");
    }, { replayops: 8, replaybytes: 8192 });
    if (duringRead) assertEquals(await read, inventory);
    assertEquals(inventory, [permission, moved]);
    assertEquals(owner.permissions(scope, entry), [permission, moved]);
  });
}

Deno.test("a permission with newly known ancestry survives the older inventory", async () => {
  const owner = new RequestLifetimes();
  const scope = permission.sessionID;
  const child = { ...permission, id: "unrouted", sessionID: "helper" };
  owner.receive({ op: "permission.upsert", request: child });
  const entries = new Map<string, ReturnType<typeof permissionEntry>>();
  const entry = (id: string) => entries.get(id);
  assertEquals(owner.permissions(scope, entry), []);

  const held = Promise.withResolvers<PermissionRequest[]>();
  const fresh = Promise.withResolvers<PermissionRequest[]>();
  const signals: AbortSignal[] = [];
  const read = owner.readPermissions(scope, entry, (signal) => {
    signals.push(signal);
    return signals.length === 1 ? held.promise : fresh.promise;
  }, { replayops: 8, replaybytes: 8192 });
  const helper = { ...permissionEntry(child.sessionID), parentID: scope };
  entries.set(child.sessionID, helper);
  owner.observePermissionScopes({
    generation: "index",
    revision: 2,
    baseline: false,
    changes: [{ id: child.sessionID, before: undefined, after: helper }],
  }, entry);

  // Even if the original load ignores abort, its omission cannot retire child.
  held.resolve([]);
  await Promise.resolve();
  assertEquals(owner.permissions(scope, entry), [child]);
  assertEquals(signals.map((signal) => signal.aborted), [true, false]);
  fresh.resolve([child]);
  assertEquals(await read, [child]);
});

Deno.test("moving a permission re-derives both covering scopes", async () => {
  const owner = new RequestLifetimes();
  const before = permission.sessionID;
  const after = "new-session";
  const entry = () => ({});
  const budget = { replayops: 8, replaybytes: 8192 };
  const existing = { ...permission, id: "other-permission", sessionID: after };
  const updated = { ...permission, title: "Edited in place" };
  assertEquals(
    await owner.readPermissions(
      before,
      entry,
      () => Promise.resolve([permission]),
      budget,
    ),
    [permission],
  );
  assertEquals(
    await owner.readPermissions(
      after,
      entry,
      () => Promise.resolve([existing]),
      budget,
    ),
    [existing],
  );
  const unexpected = () => Promise.reject(new Error("coverage was discarded"));
  owner.receive({ op: "permission.upsert", request: updated });
  assertEquals(await owner.readPermissions(before, entry, unexpected, budget), [
    updated,
  ]);

  const moved = { ...updated, sessionID: after };
  owner.receive({ op: "permission.upsert", request: moved });
  assertEquals(owner.permissions(before, entry), []);
  assertEquals(owner.permissions(after, entry), [moved, existing]);
  let oldReads = 0;
  assertEquals(
    await owner.readPermissions(before, entry, () => {
      oldReads++;
      return Promise.resolve([]);
    }, budget),
    [],
  );
  assertEquals(oldReads, 1);
  let newReads = 0;
  assertEquals(
    await owner.readPermissions(after, entry, () => {
      newReads++;
      return Promise.resolve([moved, existing]);
    }, budget),
    [moved, existing],
  );
  assertEquals(newReads, 1);
});

Deno.test("a stale scope read cannot move a live permission back to its old session", async () => {
  const owner = new RequestLifetimes();
  const scope = permission.sessionID;
  const entry = () => ({});
  const moved = { ...permission, sessionID: "new-session" };
  owner.receive({ op: "permission.upsert", request: permission });
  const held = Promise.withResolvers<PermissionRequest[]>();
  const fresh = Promise.withResolvers<PermissionRequest[]>();
  const signals: AbortSignal[] = [];
  const read = owner.readPermissions(scope, entry, (signal) => {
    signals.push(signal);
    return signals.length === 1 ? held.promise : fresh.promise;
  }, { replayops: 8, replaybytes: 8192 });
  owner.receive({ op: "permission.upsert", request: moved });
  held.resolve([permission]);
  await Promise.resolve();
  assertEquals(owner.permissions(scope, entry), []);
  assertEquals(owner.permissions(moved.sessionID, entry), [moved]);
  assertEquals(signals.map((signal) => signal.aborted), [true, false]);
  assertEquals(owner.permissionRecovery(scope)?.kind, "pending");
  fresh.resolve([]);
  assertEquals(await read, []);
  assertEquals(owner.permissions(moved.sessionID, entry), [moved]);
});

Deno.test("a permission first observed outside a scope wins over its older inventory row", async () => {
  const owner = new RequestLifetimes();
  const scope = permission.sessionID;
  const entry = () => ({});
  const destination = { ...permission, sessionID: "new-session" };
  const fresh = { ...permission, id: "inventory-only" };
  const held = Promise.withResolvers<PermissionRequest[]>();
  const signals: AbortSignal[] = [];
  const budget = { replayops: 1, replaybytes: 8192 };
  const read = owner.readPermissions(scope, entry, (signal) => {
    signals.push(signal);
    return held.promise;
  }, budget);

  owner.receive({ op: "permission.upsert", request: destination });
  owner.receive({
    op: "permission.upsert",
    request: { ...destination, id: "unrelated" },
  });
  assertEquals(owner.get("permission", permission.id)?.permission, destination);
  assertEquals(signals.map((signal) => signal.aborted), [false]);
  held.resolve([permission, fresh]);

  assertEquals(await read, [fresh]);
  assertEquals(owner.permissions(scope, entry), [fresh]);
  assertEquals(owner.get("permission", permission.id)?.permission, destination);
  assertEquals(
    await owner.readPermissions(scope, entry, () => {
      throw new Error("the unrelated inventory row remains cacheable");
    }, budget),
    [fresh],
  );
});

function permissionEntry(id: string): import("@otk/protocol").IndexEntry {
  return {
    id,
    directory: "/repo",
    projectID: "project",
    title: id,
    archived: false,
    status: "idle",
    timeCreated: 1,
    timeUpdated: 1,
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    digest: { state: "digesting", revision: 0, turns: {} },
  };
}
const question: QuestionRequest = {
  id: "q",
  sessionID: "child",
  questions: [{
    text: "Pick",
    options: [{ label: "A" }],
    custom: true,
    multiple: false,
  }],
};
const permission: PermissionRequest = {
  id: "p",
  sessionID: "child",
  kind: "read",
  title: "Read",
  patterns: [],
  alwaysPatterns: [],
  options: standardPermissionOptions,
  detail: { kind: "generic", summary: "Read" },
  time: 1,
};
const form: FormRequest = {
  id: "q",
  owner: { kind: "session", sessionID: "child" },
  directory: "/repo",
  title: "Pick",
  fields: [{
    key: "q0",
    type: "string",
    custom: true,
    options: [{ label: "A", value: "A" }],
  }],
  presentation: "question",
};
const entry = (id: string) => ({
  id,
  parentID: id === "child" ? "parent" : undefined,
});

Deno.test("retirement preserves canonical permission, question and form input until its captured release succeeds", () => {
  for (const kind of ["permission", "question", "form"] as const) {
    const owner = new RequestLifetimes();
    if (kind === "permission") {
      owner.receive({ op: "permission.upsert", request: permission });
      owner.draft(kind, permission.id, "Keep unsent feedback");
    } else if (kind === "question") {
      owner.receive({ op: "question.upsert", request: question });
      createQuestionForm(question, undefined, owner).typeOwn(
        0,
        "Keep unsent feedback",
      );
    } else {
      owner.receive({
        op: "form.upsert",
        request: { ...form, presentation: undefined },
      });
      createForm(form, undefined, owner).text("q0", "Keep unsent feedback");
    }
    const id = kind === "permission" ? permission.id : question.id;
    owner.retire(
      kind,
      id,
      "settled-remotely",
      "native retirement before tombstone",
    );
    owner.retireSessions((id) => id === "child");
    const captured = owner.retention("child", entry);
    assertEquals(captured.inputs.length, 1);
    assertEquals(
      captured.inputs[0].value.includes("Keep unsent feedback"),
      true,
    );
    assertEquals(owner.retention("unrelated", entry).inputs, []);
    assertEquals(owner.retention("parent", entry).inputs, captured.inputs);
    captured.discard();
    assertEquals(owner.retention("child", entry).inputs, []);
    const late = owner.settlement(kind, id);
    owner.draft(kind, id, "new draft");
    // Late local success cannot erase the input kept by remote retirement.
    late();
    assertEquals(owner.draft(kind, id), "new draft");
    const stale = owner.retention("child", entry);
    owner.draft(kind, id, "newer draft while navigation settles");
    stale.discard();
    assertEquals(owner.draft(kind, id), "newer draft while navigation settles");
    const local = new RequestLifetimes();
    local.receive({ op: "permission.upsert", request: permission });
    local.draft("permission", permission.id, "submitted");
    local.settlement("permission", permission.id)();
    local.draft(
      "permission",
      permission.id,
      "stale view write after confirmed submission",
    );
    assertEquals(local.retention("child", entry).inputs, []);
  }
});

Deno.test("draft retention waits for a deferred framework commit", () => {
  const pending: (() => void)[] = [];
  const factory: StateFactory = (initial) => {
    const store = createState(initial);
    return {
      ...store,
      update: (change) => {
        pending.push(() => store.update(change));
      },
    };
  };
  const owner = new RequestLifetimes();
  owner.receive({
    op: "form.upsert",
    request: { ...form, presentation: undefined },
  });
  createForm(form, factory, owner).text("q0", "committed text");
  for (const commit of pending) commit();
  assertEquals(
    createForm(form, undefined, owner).derive().answer.q0,
    "committed text",
  );
});

Deno.test("deleted request transfer keeps separate exact values and fences empty rows, late writes and settlement", () => {
  const owner = new RequestLifetimes();
  const lookup = (id: string) => ({
    parentID: ["child", "live"].includes(id) ? "parent" : undefined,
    deleted: ["parent", "child", "foreign"].includes(id),
  });
  const rows = [
    ["exact", "parent", "  same\nvalue\n"],
    ["descendant", "child", "  same\nvalue\n"],
    ["empty", "parent", ""],
    ["live", "live", "Leave the live helper alone"],
    ["foreign", "foreign", "Leave unrelated deletion alone"],
  ];
  for (const [id, sessionID, value] of rows) {
    owner.receive({
      op: "permission.upsert",
      request: { ...permission, id, sessionID },
    });
    owner.draft("permission", id, value);
  }
  owner.retireSessions((id) => lookup(id).deleted);
  const settle = owner.settlement("permission", "exact");
  owner.transferDeleted("parent", lookup, (values, release) => {
    assertEquals(values, [rows[0][2], rows[1][2]]);
    assertEquals(owner.draft("permission", "exact"), rows[0][2]);
    release();
  });
  settle();
  for (const id of ["exact", "descendant", "empty"]) {
    owner.draft("permission", id, "Stale view save");
    assertEquals(owner.draft("permission", id), undefined);
  }
  assertEquals(owner.get("permission", "exact")?.state, "retired");
  assertEquals(owner.draft("permission", "live"), rows[3][2]);
  assertEquals(owner.draft("permission", "foreign"), rows[4][2]);
  owner.transferDeleted("parent", lookup, (values, release) => {
    assertEquals(values, []);
    release();
  });
});

Deno.test("captured local settlement consumes submitted input across native delivery order without consuming newer input", () => {
  for (const kind of ["permission", "question", "form"] as const) {
    for (const nativeFirst of [false, true]) {
      const make = () => {
        const owner = new RequestLifetimes();
        if (kind === "permission") {
          owner.receive({ op: "permission.upsert", request: permission });
        } else if (kind === "question") {
          owner.receive({ op: "question.upsert", request: question });
        } else {owner.receive({
            op: "form.upsert",
            request: { ...form, presentation: undefined },
          });}
        return owner;
      };
      const id = kind === "permission" ? permission.id : question.id;
      const submitted = kind === "permission" ? "Submitted feedback" : {
        drafts: { q0: { text: "Submitted answer", touched: true } },
        review: true,
        step: 0,
      };
      const owner = make();
      owner.draft(kind, id, submitted);
      const confirmed = owner.settlement(kind, id);
      if (nativeFirst) {
        owner.retire(
          kind,
          id,
          "settled-remotely",
          "native delivery before RPC confirmation",
        );
      }
      confirmed();
      assertEquals(owner.draft(kind, id), undefined);
      owner.draft(kind, id, submitted); // Stale unmounted view writes are fenced.
      assertEquals(owner.retention("child", entry).inputs, []);
      const newerOwner = make();
      newerOwner.draft(kind, id, submitted);
      const late = newerOwner.settlement(kind, id);
      newerOwner.draft(kind, id, "Newer unsent input");
      if (nativeFirst) {
        newerOwner.retire(kind, id, "settled-remotely", "remote completion");
      }
      late();
      assertEquals(newerOwner.draft(kind, id), "Newer unsent input");
    }
  }
});

Deno.test("inventory replacement publishes one coherent request projection", () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  const observations: string[][] = [];
  owner.subscribe(() => observations.push(owner.questions().map((q) => q.id)));
  owner.replace("question", [{ ...question, id: "new" }], "parent", entry);
  assertEquals(observations, [["new"]]);
});

Deno.test("inventory scope witnesses bridge missing ancestry but never override a proven move", () => {
  const owner = new RequestLifetimes();
  const rows = new Map<string, { id: string; parentID?: string }>();
  const lookup = (id: string) => rows.get(id);
  owner.replace("question", [question], "parent", lookup);
  assertEquals(owner.questions("parent", lookup), [question]);
  rows.set("child", { id: "child", parentID: "other" });
  rows.set("other", { id: "other" });
  assertEquals(owner.questions("parent", lookup), []);
  assertEquals(owner.questions("other", lookup), [question]);
  owner.replace("question", [], "parent", lookup);
  assertEquals(owner.questions("other", lookup), [question]);
});

Deno.test("replace on question never retires a form and form.upsert never synthesizes a question", () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "form.upsert", request: form });
  assertEquals(owner.questions("parent", entry), []);
  assertEquals(owner.forms("parent", entry).map((item) => item.id), ["q"]);
  owner.receive({ op: "question.upsert", request: question });
  assertEquals(owner.questions("parent", entry).map((item) => item.id), ["q"]);
  owner.replace("question", [], "parent", entry);
  assertEquals(owner.questions(), []);
  assertEquals(owner.forms("parent", entry).map((item) => item.id), ["q"]);
  owner.receive({ op: "form.remove", requestID: "q" });
  assertEquals(owner.forms(), []);
});
for (const kind of ["question", "form", "permission"] as const) {
  Deno.test(`local ${kind} dismissal keeps authority and dirty input independently of connectivity`, () => {
    const owner = new RequestLifetimes();
    owner.receive(
      kind === "question"
        ? { op: "question.upsert", request: question }
        : kind === "form"
        ? { op: "form.upsert", request: { ...form, presentation: undefined } }
        : { op: "permission.upsert", request: permission },
    );
    if (kind === "question") {
      createQuestionForm(question, undefined, owner).typeOwn(0, "dirty answer");
    } else if (kind === "form") {
      createForm(form, undefined, owner).text("q0", "dirty answer");
    } else owner.draft(kind, "p", "dirty reason");
    const id = kind === "permission" ? "p" : "q";
    owner.dismiss(kind, id);
    assertEquals(owner.get(kind, id)?.state, "pending");
    assertEquals(owner.dismissed("parent", entry).length, 1);
    assertEquals(
      owner.permissions("parent", entry, true).length +
        owner.questions("parent", entry, true).length +
        owner.forms("parent", entry, true).length,
      0,
    );
    owner.show(kind, id);
    if (kind === "question") {
      assertEquals(createQuestionForm(question, undefined, owner).answers(), [[
        "dirty answer",
      ]]);
    } else if (kind === "form") {
      assertEquals(
        createForm(form, undefined, owner).derive().answer.q0,
        "dirty answer",
      );
    } else assertEquals(owner.draft(kind, id), "dirty reason");
  });
}
Deno.test("retirement while a response is pending fences its late completion and stale inventory", async () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  const rpc = Promise.withResolvers<void>();
  const confirmed = owner.settlement("question", "q");
  const response = rpc.promise.then(confirmed);
  owner.receive({ op: "question.remove", requestID: "q", sessionID: "child" });
  rpc.resolve();
  await response;
  owner.replace("question", [question], "parent", entry);
  assertEquals(owner.questions(), []);
  assertEquals(owner.get("question", "q")?.state, "settled-remotely");
});
Deno.test("confirmation releases reply custody after native retirement wins delivery", async () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  const rpc = Promise.withResolvers<void>();
  const response = owner.respond(
    "question",
    "q",
    "dismiss",
    () => rpc.promise,
    undefined,
    { clientID: "client", key: "dismiss" },
  );
  owner.receive({ op: "question.remove", requestID: "q", sessionID: "child" });
  assertEquals(owner.get("question", "q")?.replyIntent?.key, "dismiss");
  rpc.resolve();
  await response;
  assertEquals(owner.snapshot(), []);
  owner.replace("question", [question], "parent", entry);
  assertEquals(owner.questions(), []);
});
Deno.test("failed reconnect inventory cannot change a locally dismissed request or its draft", async () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  createQuestionForm(question, undefined, owner).typeOwn(0, "keep");
  owner.dismiss("question", "q");
  try {
    await Promise.reject(new Error("inventory unavailable"));
  } catch { /* Only successful inventory reaches replace. */ }
  assertEquals(owner.questions().length, 1);
  assertEquals(owner.questions(undefined, undefined, true), []);
  owner.show("question", "q");
  assertEquals(createQuestionForm(question, undefined, owner).answers(), [[
    "keep",
  ]]);
});
Deno.test("child deletion retires every parent projection even before a removal arrives", () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  owner.receive({ op: "permission.upsert", request: permission });
  assertEquals(owner.questions("parent", entry).length, 1);
  owner.retireSessions((id) => id === "child");
  assertEquals(owner.questions("parent", entry), []);
  assertEquals(owner.permissions("parent", entry), []);
  owner.receive({
    op: "question.upsert",
    request: { ...question, id: "late" },
  });
  assertEquals(owner.questions(), []);
});
Deno.test("live attention beats an older inventory before absence retirement", () => {
  const owner = new RequestLifetimes();
  owner.receive({ op: "question.upsert", request: question });
  owner.replace("question", [], "parent", entry, [{
    op: "question.upsert",
    request: question,
  }]);
  assertEquals(owner.questions("parent", entry), [question]);
});

Deno.test("an older saved question-form row restores as its question only, with the draft", () => {
  const question: QuestionRequest = { id: "f", sessionID: "s", questions: [] };
  const form: FormRequest = {
    id: "f",
    owner: { kind: "session", sessionID: "s" },
    directory: "/repo",
    title: "Continue?",
    presentation: "question",
    fields: [],
  };
  const requests = new RequestLifetimes();
  requests.restore([["input:f", {
    id: "f",
    kind: "input",
    state: "pending",
    sessionID: "s",
    question,
    form,
    draft: "Kept",
  }], ["input:g", {
    id: "g",
    kind: "input",
    state: "pending",
    sessionID: "s",
    form: { ...form, id: "g", presentation: undefined },
    draft: "Typed",
  }]]);
  requests.receive({ op: "question.upsert", request: question });
  assertEquals(requests.draft("question", "f"), "Kept");
  assertEquals(requests.questions("s").map(({ id }) => id), ["f"]);
  assertEquals(requests.forms("s"), []);
  assertEquals(requests.draft("form", "g"), "Typed");
});
