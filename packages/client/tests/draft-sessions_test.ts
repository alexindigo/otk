// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type {
  HarnessInstance,
  InboxSnapshot,
  ModelCatalog,
  RpcMethod,
} from "@otk/protocol";
import {
  buildDraftCreateParams,
  chooseSlot,
  createDrafts,
  createInbox,
  createInputGuard,
  createNavigation,
  createSessionActions,
  createShellNavigation,
  DEFAULT_MODEL_SENTINEL,
  draftHash,
  draftOfferIssues,
  draftRoute,
  emptyDraft,
  mergedModelGroups,
  migrateModelPreferences,
  placeDraftInstances,
  projectRoute,
  recordRecentSlottedModel,
  RequestFailure,
  sessionKey,
  slottedModelKey,
  toggleFavouriteSlottedModel,
} from "../mod.ts";
import { matchingSlottedKeys } from "../model-groups.ts";
import { createProjectProjection } from "../project-projection.ts";
import { promptPartition } from "../prompt-record.ts";
import { cachedSessionDirectory } from "../session-actions.ts";
import { shellFixture } from "./shell-fixture.ts";

Deno.test("draftHash and draftRoute encode/decode draft URLs and stay disjoint from projectRoute", () => {
  const project = { sidecarId: "local", directory: "/home/user/Projects/iput" };
  const draftID = "11111111-2222-3333-4444-555555555555";
  const hash = draftHash(project, draftID);
  assertEquals(draftRoute(hash), { ...project, draftID });
  assertEquals(projectRoute(hash), undefined);
  assertEquals(draftRoute("#project/local/%2Fp"), undefined);
  assertEquals(draftRoute("#project/local/%2Fp/discovered"), undefined);
});

Deno.test("Navigation preserves explicit draft: true discriminator on history entries", () => {
  const location = { hash: "", pathname: "/", search: "" };
  const stack: { state: unknown; hash: string }[] = [{ state: null, hash: "" }];
  let cursor = 0;
  const listeners = new Set<() => void>();
  const nav = createNavigation(
    {
      accept: () => true,
      apply: () => {},
      intent: () => {},
    },
    {
      location,
      history: {
        get state() {
          return stack[cursor].state;
        },
        pushState(state, _unused, url) {
          const hash = String(url).slice(String(url).indexOf("#"));
          location.hash = hash;
          stack.splice(cursor + 1);
          stack.push({ state, hash });
          cursor = stack.length - 1;
        },
        replaceState(state, _unused, url) {
          const hash = url
            ? String(url).slice(String(url).indexOf("#"))
            : location.hash;
          location.hash = hash;
          stack[cursor] = { state, hash };
        },
        go(delta = 0) {
          cursor = Math.max(0, Math.min(stack.length - 1, cursor + delta));
          location.hash = stack[cursor].hash;
          for (const listener of listeners) listener();
        },
      },
      listen(changed) {
        listeners.add(changed);
        return () => listeners.delete(changed);
      },
    },
  );
  nav.start();
  const hash = draftHash(
    { sidecarId: "local", directory: "/p" },
    "11111111-2222-3333-4444-555555555555",
  );
  nav.open(hash, "push", { draft: true });
  assertEquals(nav.current()?.draft, true);
  assertEquals(nav.current()?.hash, hash);
  nav.stop();
});

Deno.test("createProjectProjection keeps explicitly added empty projects visible as live rows", () => {
  const projection = createProjectProjection({ entry: () => undefined });
  const inbox: InboxSnapshot = {
    projects: [{
      directory: "/projects/iput",
      added: true,
      inactive: false,
      lastVisit: 10,
    }],
    tasks: [],
    seen: {},
    finishes: {},
    pathTemplates: [],
  };
  projection.inbox(inbox);
  assertEquals(projection.directories(), ["/projects/iput"]);
  assertEquals(projection.row("/projects/iput", 20)?.added, true);

  // Unconfirmed seeded rows stay hidden until live inbox readiness arrives.
  let ready = false;
  const gated = createProjectProjection({
    entry: () => undefined,
    inboxReady: () => ready,
  });
  gated.inbox(inbox);
  assertEquals(gated.directories(), []);
  ready = true;
  gated.inbox(inbox, {
    baseline: true,
    projects: [],
    sessions: [],
    tasks: false,
    discovery: false,
  });
  assertEquals(gated.directories(), ["/projects/iput"]);
});

Deno.test("drafts.rehome transfers draft text and PromptRecord custody in place keeping messageID and retainedFrom", () => {
  const drafts = createDrafts(undefined, {
    scope: {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      remove: () => Promise.resolve(),
      sweep: () => Promise.resolve(),
    },
    unavailable: () => {},
    savePrompts: () => {},
  });
  const fromKey = sessionKey("local", "11111111-2222-3333-4444-555555555555");
  const toKey = sessionKey("local", "tstv1-created");
  drafts.writer(fromKey)({
    ...emptyDraft(),
    slot: "secondary-slot",
    input: "Keep these bytes",
    chips: [{
      id: "img-1",
      label: "Image 1",
      part: {
        kind: "file",
        source: "upload",
        name: "shot.png",
        mime: "image/png",
        dataBase64: "AAAA",
      },
    }],
  });
  const before = drafts.prompts!.draft(fromKey)!;
  assert(before);
  assertEquals(drafts.rehome!(fromKey, toKey), true);
  const after = drafts.prompts!.draft(toKey)!;
  assert(after);
  assertEquals(drafts.prompts!.draft(fromKey), undefined);
  assertEquals(after.messageID, before.messageID);
  assertEquals(promptPartition(after), fromKey);
  assertEquals(after.retainedFrom, fromKey);
  assertEquals(drafts.current(toKey).input, "Keep these bytes");
  assertEquals(drafts.current(toKey).slot, "secondary-slot");
});

Deno.test("placeDraftInstances filters connected instances for one placed profile", () => {
  const base: HarnessInstance = {
    id: "profile",
    label: "Workbench",
    displayName: "Primary",
    kind: "primary-kind",
    adapterKind: "primary-slot",
    version: "1",
    status: "connected",
    capabilities: [],
  };
  const extra: HarnessInstance = {
    ...base,
    id: "extra",
    profileID: base.id,
    displayName: "Secondary",
    kind: "secondary-kind",
    adapterKind: "secondary-slot",
  };
  const offline: HarnessInstance = {
    ...extra,
    id: "offline",
    status: "unavailable",
  };
  const foreign: HarnessInstance = {
    ...extra,
    id: "foreign",
    profileID: "other-place",
  };
  assertEquals(placeDraftInstances(undefined, [base, extra]), []);
  assertEquals(
    placeDraftInstances(base.id, [base, offline, extra, foreign]).map((i) =>
      i.id
    ),
    ["profile", "extra"],
  );
});

Deno.test("buildDraftCreateParams enforces XOR destination, omits instance on Host, sets waitFor on stopped container, and blocks unavailable slots", () => {
  const dir = "/projects/iput";
  const key = "11111111-2222-3333-4444-555555555555";
  const hostResult = buildDraftCreateParams({
    target: {
      kind: "new-task",
      sidecarId: "local",
      directory: dir,
      draftID: key,
      name: "Build",
    },
    slot: "primary-slot",
    correlationKey: key,
    execution: { desired: { mode: "host" }, running: true },
    hostSlots: ["primary-slot"],
  });
  assertEquals(hostResult, {
    ok: true,
    waitForContainer: false,
    params: {
      directory: dir,
      name: "Build",
      slot: "primary-slot",
      correlationKey: key,
    },
  });
  assert(hostResult.ok);
  assertEquals("instance" in hostResult.params, false);
  assertEquals("taskID" in hostResult.params, false);

  // Host rejects unavailable slot instead of falling back to Host.
  assertEquals(
    buildDraftCreateParams({
      target: { kind: "project", sidecarId: "local", directory: dir },
      slot: "secondary-slot",
      execution: { desired: { mode: "host" }, running: true },
      hostSlots: ["primary-slot"],
    }),
    { ok: false, reason: "The selected adapter is not available right now." },
  );

  // Stopped container uses waitFor + slot and taskID XOR directory.
  const desired = {
    mode: "container" as const,
    scope: { kind: "project" as const, id: "p-1" },
    template: "default",
  };
  const stopped = buildDraftCreateParams({
    target: {
      kind: "task",
      sidecarId: "local",
      directory: dir,
      taskID: "task-1",
    },
    slot: "secondary-slot",
    correlationKey: key,
    execution: { desired, running: false },
  });
  assertEquals(stopped, {
    ok: true,
    waitForContainer: true,
    params: {
      taskID: "task-1",
      waitFor: desired,
      slot: "secondary-slot",
      correlationKey: key,
    },
  });
  assert(stopped.ok);
  assertEquals("directory" in stopped.params, false);

  // Running container rejects slot that is no longer available in that container.
  assertEquals(
    buildDraftCreateParams({
      target: { kind: "project", sidecarId: "local", directory: dir },
      slot: "secondary-slot",
      execution: { desired, running: true },
      containerSlots: ["primary-slot"],
    }),
    { ok: false, reason: "The selected adapter is not available right now." },
  );
});

Deno.test("mergedModelGroups keys by [slot, provider, model], disambiguates collisions, and offers A14 default model when empty", () => {
  const sharedCatalog: ModelCatalog = {
    defaultState: "unknown",
    providers: [{
      id: "shared-provider",
      name: "Shared",
      models: [{
        id: "model-x",
        name: "Model X",
        variants: [],
        status: "active",
        free: null,
      }],
    }],
  };
  const collided = mergedModelGroups(
    [
      {
        slot: "slot-a",
        label: "Adapter A",
        catalog: sharedCatalog,
        connected: true,
      },
      {
        slot: "slot-b",
        label: "Adapter B",
        catalog: sharedCatalog,
        connected: true,
      },
    ],
    [],
    [],
  );
  const items = collided.flatMap((g) => g.items);
  assertEquals(items.length, 2);
  assertEquals(items.map((i) => i.key), [
    slottedModelKey("slot-a", {
      provider: "shared-provider",
      model: "model-x",
    }),
    slottedModelKey("slot-b", {
      provider: "shared-provider",
      model: "model-x",
    }),
  ]);
  assertEquals(items.map((i) => i.subtitle), ["Adapter A", "Adapter B"]);

  // Empty connected catalog offers single A14 default model entry.
  const withDefault = mergedModelGroups(
    [
      {
        slot: "slot-a",
        label: "Adapter A",
        catalog: sharedCatalog,
        connected: true,
      },
      {
        slot: "slot-b",
        label: "Adapter B",
        catalog: { defaultState: "unknown", providers: [] },
        connected: true,
      },
    ],
    [],
    [],
  );
  const defaultEntry = withDefault.flatMap((g) => g.items).find((i) =>
    i.slot === "slot-b"
  );
  assertEquals(defaultEntry?.name, "Adapter B (default model)");
  assertEquals(defaultEntry?.defaultOffer, true);
  assertEquals(defaultEntry?.ref.model, DEFAULT_MODEL_SENTINEL);
});

Deno.test("matchingSlottedKeys resolves only entries for the exact provider, model and optional slot", () => {
  const model = { provider: "shared", model: "model-x" };
  const sources = ["slot-a", "slot-b", "slot-c"].map((slot) => ({ slot }));
  const keyA = slottedModelKey("slot-a", model);
  const keyB = slottedModelKey("slot-b", model);
  const keyC = slottedModelKey("slot-c", { ...model, provider: "other" });
  const entries = new Map([[keyB, true], [keyC, true], [keyA, true]]);

  assertEquals(matchingSlottedKeys({ model }, sources, entries), [keyA, keyB]);
  assertEquals(
    matchingSlottedKeys({ slot: "slot-b", model }, sources, entries),
    [keyB],
  );
  assertEquals(
    matchingSlottedKeys({ slot: "slot-c", model }, sources, entries),
    [],
  );
});

Deno.test("mergedModelGroups shows unslotted favourites and recents in every matching slot", () => {
  const favourite = { provider: "shared", model: "favourite" };
  const recent = { provider: "shared", model: "recent" };
  const catalog: ModelCatalog = {
    defaultState: "unknown",
    providers: [{
      id: "shared",
      name: "Shared",
      models: [favourite, recent].map(({ model }) => ({
        id: model,
        name: model,
        variants: [],
        status: "active",
        free: null,
      })),
    }],
  };
  const groups = mergedModelGroups(
    [
      { slot: "slot-a", label: "Adapter A", catalog, connected: true },
      { slot: "slot-b", label: "Adapter B", catalog, connected: true },
    ],
    migrateModelPreferences([favourite]),
    migrateModelPreferences([favourite, recent]),
  );
  assertEquals(groups.map(({ label }) => label), ["Favourites", "Recent"]);
  assertEquals(
    groups.map(({ items }) =>
      items.map(({ slot, ref, favourite, subtitle }) => ({
        slot,
        ref,
        favourite,
        subtitle,
      }))
    ),
    [
      [
        {
          slot: "slot-a",
          ref: favourite,
          favourite: true,
          subtitle: "Shared (Adapter A)",
        },
        {
          slot: "slot-b",
          ref: favourite,
          favourite: true,
          subtitle: "Shared (Adapter B)",
        },
      ],
      [
        {
          slot: "slot-a",
          ref: recent,
          favourite: false,
          subtitle: "Shared (Adapter A)",
        },
        {
          slot: "slot-b",
          ref: recent,
          favourite: false,
          subtitle: "Shared (Adapter B)",
        },
      ],
    ],
  );
});

Deno.test("migrateModelPreferences, recordRecentSlottedModel, and toggleFavouriteSlottedModel preserve slot identity", () => {
  const migrated = migrateModelPreferences(
    [
      { provider: "p", model: "m1" },
      { slot: "slot-b", model: { provider: "p", model: "m1" } },
      { provider: "p", model: "m1" },
    ],
    "slot-a",
  );
  assertEquals(migrated, [
    { slot: "slot-a", model: { provider: "p", model: "m1" } },
    { slot: "slot-b", model: { provider: "p", model: "m1" } },
  ]);
  const recents = recordRecentSlottedModel(migrated, {
    slot: "slot-b",
    model: { provider: "p", model: "m1" },
  });
  assertEquals(recents[0], {
    slot: "slot-b",
    model: { provider: "p", model: "m1" },
  });
  const toggledOn = toggleFavouriteSlottedModel([], {
    slot: "slot-a",
    model: { provider: "p", model: "m1" },
  });
  assertEquals(toggledOn.length, 1);
  const toggledOff = toggleFavouriteSlottedModel(toggledOn, {
    slot: "slot-a",
    model: { provider: "p", model: "m1" },
  });
  assertEquals(toggledOff, []);
});

Deno.test("chooseSlot resets agent and variant cleanly and draftOfferIssues flags unsupported chips without deleting input", () => {
  const draft = {
    ...emptyDraft(),
    slot: "slot-a",
    agent: "coder",
    variant: "high",
    mode: "shell" as const,
    input: "Check @file and PDF",
    chips: [
      {
        id: "f1",
        label: "@src/app.ts",
        part: {
          kind: "file" as const,
          source: "path" as const,
          path: "src/app.ts",
        },
      },
      {
        id: "p1",
        label: "spec.pdf",
        part: {
          kind: "file" as const,
          source: "upload" as const,
          name: "spec.pdf",
          mime: "application/pdf",
          dataBase64: "JVBERi0=",
        },
      },
    ],
  };
  const switched = chooseSlot(draft, "slot-b");
  assertEquals(switched.slot, "slot-b");
  assertEquals(switched.agent, undefined);
  assertEquals(switched.variant, undefined);
  assertEquals(switched.input, draft.input);
  assertEquals(switched.chips.length, 2);

  const issues = draftOfferIssues(switched, {
    files: false,
    pdf: false,
    images: true,
    shell: false,
  });
  assertEquals(issues.length, 3);
  assertEquals(switched.input, "Check @file and PDF");
  assertEquals(switched.chips.length, 2);
});

Deno.test("ShellNavigation draft lifecycle: openDraft, empty GC, reload + orphan GC, redirects, unknown draft notice, and atomic Send", async () => {
  const envHash = { hash: "", pathname: "/", search: "" };
  const stack: { state: unknown; hash: string }[] = [{ state: null, hash: "" }];
  let cursor = 0;
  const f = shellFixture();
  const drafts = createDrafts(undefined, {
    scope: {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      remove: () => Promise.resolve(),
      sweep: () => Promise.resolve(),
    },
    unavailable: () => {},
    savePrompts: () => {},
  });
  const actions = createSessionActions(f);
  const guard = createInputGuard({
    drafts,
    key: actions.key,
    confirm: () => true,
  });
  const createdCalls: unknown[] = [];
  let unknownMode = false;
  f.reply((_id, method: RpcMethod, params) => {
    if (method === "tasks.createSession") {
      createdCalls.push(params);
      if (unknownMode) {
        return Promise.reject(
          new RequestFailure({
            code: "native.unknown",
            diagnosticID: "diag-1",
            retry: "none",
            facts: { outcome: "unknown" },
          }),
        );
      }
      return Promise.resolve({
        task: {
          id: "task-created",
          directory: "/p",
          name: "My draft",
          order: 0,
          sessions: ["tstv1-from-draft"],
        },
        session: {
          id: "tstv1-from-draft",
          directory: "/p",
          title: "My draft",
          projectID: "p",
          archived: false,
          time: { created: 1, updated: 1 },
        },
        approval: { selected: false, effective: false, projectEnabled: true },
      });
    }
    return Promise.resolve(null);
  });

  const nav = createShellNavigation({
    resources: f.resources,
    actions,
    guard,
    drafts,
    session: f.session,
    presence: () => ({ focused: true, visible: true }),
    confirm: () => true,
    forkReplyTime: () => "",
    environment: {
      location: envHash,
      history: {
        get state() {
          return stack[cursor].state;
        },
        pushState(state, _u, url) {
          const hash = String(url).slice(String(url).indexOf("#"));
          envHash.hash = hash;
          stack.splice(cursor + 1);
          stack.push({ state, hash });
          cursor = stack.length - 1;
        },
        replaceState(state, _u, url) {
          const hash = url
            ? String(url).slice(String(url).indexOf("#"))
            : envHash.hash;
          envHash.hash = hash;
          stack[cursor] = { state, hash };
        },
        go(delta = 0) {
          cursor = Math.max(0, Math.min(stack.length - 1, cursor + delta));
          envHash.hash = stack[cursor].hash;
        },
      },
      listen: () => () => {},
    },
  });
  nav.start();
  try {
    // 1. Open an empty draft -> URL is #project/.../new/<draftID>, 0 createSession calls.
    const emptyDraftRow = nav.openDraft({
      kind: "project",
      sidecarId: "local",
      directory: "/p",
    });
    assertEquals(createdCalls.length, 0);
    assertEquals(draftRoute(envHash.hash)?.draftID, emptyDraftRow.id);
    assertEquals(nav.pane().waiting?.phase, "draft");

    // 2. Navigating away drops empty untouched draft.
    nav.openProject({ sidecarId: "local", directory: "/p" });
    assertEquals(nav.taskNavigation.selectedWaiting(), undefined);

    // A permission-only draft is deliberate input, including explicit false.
    const permissionDraft = nav.openDraft({
      kind: "project",
      sidecarId: "local",
      directory: "/p",
    });
    assert(
      "setDraftPermissionAuto" in nav &&
        typeof nav.setDraftPermissionAuto === "function",
    );
    for (const choice of [true, false]) {
      nav.setDraftPermissionAuto(permissionDraft.id, choice);
      nav.openProject({ sidecarId: "local", directory: "/p" });
      const saved = JSON.parse(JSON.stringify(nav.draftReload.snapshot()));
      const row = saved.drafts.find((item: { row: { id: string } }) =>
        item.row.id === permissionDraft.id
      )?.row;
      assertEquals(row?.permissionAuto, choice);
      nav.draftReload.restore(saved);
      assertEquals(
        nav.openDraft(permissionDraft.target).id,
        permissionDraft.id,
      );
    }
    nav.setDraftPermissionAuto(permissionDraft.id, null);
    nav.openProject({ sidecarId: "local", directory: "/p" });
    assertEquals(nav.taskNavigation.selectedWaiting(), undefined);

    // 3. Named task draft with text stays visible across leave and rename.
    const draftID = "22222222-3333-4444-5555-666666666666";
    const named = nav.openDraft({
      kind: "new-task",
      sidecarId: "local",
      directory: "/p",
      draftID,
      name: "Initial name",
    });
    assertEquals(nav.renameDraft(named.id, "Renamed draft"), true);
    const dk = sessionKey("local", named.id);
    drafts.writer(dk)({ ...emptyDraft(), input: "First prompt" });
    assertEquals(
      nav.taskNavigation.draftTabs?.({ sidecarId: "local", directory: "/p" })
        .map((t) => t.name),
      ["Renamed draft"],
    );

    // 4. Snapshot/restore preserves draft and parks ownerless draft text as orphan.
    const snapshot = nav.draftReload.snapshot();
    const orphanKey = sessionKey(
      "local",
      "99999999-8888-7777-6666-555555555555",
    );
    drafts.writer(orphanKey)({
      ...emptyDraft(),
      input: "Ownerless draft text",
    });
    nav.draftReload.restore(snapshot);
    assert(
      drafts.orphanRecoveries().some((r) =>
        r.draft.input === "Ownerless draft text"
      ),
    );

    // 5. Unknown outcome on idempotency:"none" holds without auto-retry.
    unknownMode = true;
    const held = await nav.sendDraft(named.id);
    assertEquals(held, undefined);
    assertEquals(
      nav.taskNavigation.selectedWaiting()?.reason,
      "Checking whether the session was created",
    );
    // Double-Send while creating/holding is gated.
    assertEquals(await nav.sendDraft(named.id), undefined);
    assertEquals(createdCalls.length, 1);

    // 6. Fresh draft Send succeeds, rehomes draft custody, redirects URL, and replaces stale hash.
    unknownMode = false;
    const draft2ID = "33333333-4444-5555-6666-777777777777";
    const row2 = nav.openDraft({
      kind: "new-task",
      sidecarId: "local",
      directory: "/p",
      draftID: draft2ID,
      name: "My draft",
    });
    const dk2 = sessionKey("local", row2.id);
    drafts.writer(dk2)({ ...emptyDraft(), input: "Hello world" });
    nav.setDraftPermissionAuto(row2.id, false);
    let deliveredText = "";
    const created = await nav.sendDraft(row2.id, (selection, draft) => {
      assertEquals(
        f.resources.approvals(selection.sidecarId).policy(selection.sessionID),
        { on: false, selected: false },
      );
      deliveredText = draft.input;
      return Promise.resolve();
    });
    assertEquals(
      (createdCalls.at(-1) as { permissionAuto?: boolean }).permissionAuto,
      false,
    );
    assertEquals(created, {
      sidecarId: "local",
      sessionID: "tstv1-from-draft",
    });
    assertEquals(deliveredText, "Hello world");
    assert(envHash.hash.includes("tstv1-from-draft"));
  } finally {
    nav.stop();
  }
});

Deno.test("cachedSessionDirectory resolves created receipt or warm transcript directory before index", () => {
  const fromCreated = cachedSessionDirectory(
    {
      transcripts: {
        createdInfo: (target: { sessionID: string }) =>
          target.sessionID === "tstv1-created"
            ? { id: "tstv1-created", directory: "/repo/created" }
            : undefined,
        get: () => undefined,
      } as unknown as import("../session.ts").ClientSession["transcripts"],
    },
    { sidecarId: "local", sessionID: "tstv1-created" },
  );
  assertEquals(fromCreated, "/repo/created");
  const cached = cachedSessionDirectory(
    {
      transcripts: {
        get: (target: { sessionID: string }) =>
          target.sessionID === "tstv1-new"
            ? { state: { info: { id: "tstv1-new", directory: "/repo/work" } } }
            : undefined,
      } as unknown as import("../session.ts").ClientSession["transcripts"],
    },
    { sidecarId: "local", sessionID: "tstv1-new" },
  );
  assertEquals(cached, "/repo/work");
  assertEquals(
    cachedSessionDirectory(
      {},
      { sidecarId: "local", sessionID: "tstv1-missing" },
    ),
    undefined,
  );
});

Deno.test("createInbox projectsConfirmed stays false for unconfirmed seed, survives welcome and inbox.entities, and resets on clearSeed and stop", () => {
  const dir = "/home/user/Projects/_distribution";
  const record = {
    directory: dir,
    added: true,
    inactive: false,
    lastVisit: 100,
  };
  const inbox = createInbox({ call: () => Promise.resolve(null as never) });
  const projection = createProjectProjection({
    entry: () => undefined,
    inbox: () => inbox.state.inbox,
    inboxReady: () => inbox.projectsConfirmed ?? inbox.state.ready,
    entities: () => inbox.entities,
  });
  const unobserve = inbox.observeChanges((changes) => {
    projection.inbox(inbox.state.inbox, changes);
    if (changes.baseline || changes.entities) {
      projection.entities(changes.baseline ? "all" : changes.entities!);
    }
  });
  try {
    assertEquals(inbox.projectsConfirmed, false);
    inbox.seed?.({ projects: [record] });
    assertEquals(inbox.projectsConfirmed, false);
    assertEquals(projection.directories(), []);

    inbox.admitProject?.(record);
    assertEquals(inbox.projectsConfirmed, true);
    assertEquals(projection.directories(), [dir]);

    inbox.receive({
      t: "inbox.snapshot",
      generation: "g1",
      revision: 1,
      inbox: {
        projects: [record],
        tasks: [],
        seen: {},
        finishes: {},
        pathTemplates: [],
      },
    });
    assertEquals(inbox.projectsConfirmed, true);
    assertEquals(inbox.state.ready, true);
    assertEquals(projection.directories(), [dir]);

    // Reconnect: welcome resets ready=false, then inbox.entities arrives before inbox.snapshot.
    inbox.receive({
      t: "welcome",
      protocol: 17,
      messages: {
        version: 1,
        defaultPageLimit: 50,
        maxPageLimit: 200,
        maxContentBytes: 1_000_000,
      },
      requests: {
        protocol: 1,
        principal: "alice",
        maxInFlight: 64,
        leaseMs: 60_000,
      },
      sidecar: {
        version: "test",
        build: "test",
        instance: "test",
        harness: { kind: "test", version: "test", url: "" },
      },
    } as never);
    assertEquals(inbox.state.ready, false);
    assertEquals(inbox.projectsConfirmed, true);
    inbox.receive({
      t: "inbox.entities",
      generation: "g2",
      entityRevision: 1,
      baseline: true,
      entities: {
        [`project:${dir}`]: {
          kind: "project",
          id: dir,
          state: "none",
          revision: 1,
          counts: { unseen: 0 },
        },
      },
    } as never);
    assertEquals(inbox.state.ready, false);
    assertEquals(inbox.projectsConfirmed, true);
    assertEquals(projection.directories(), [dir]);

    // Principal switch clears unconfirmed/retained seed and resets projectsConfirmed.
    inbox.clearSeed?.();
    assertEquals(inbox.projectsConfirmed, false);
    assertEquals(projection.directories(), []);

    // Confirm again via admitProject, then stop() resets projectsConfirmed.
    inbox.admitProject?.(record);
    assertEquals(inbox.projectsConfirmed, true);
    inbox.stop();
    assertEquals(inbox.projectsConfirmed, false);
  } finally {
    unobserve();
    inbox.stop();
  }
});
