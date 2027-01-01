// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertMatch,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { parseJson } from "@otk/json";
import {
  ascendingID,
  type ClockedContent,
  type ContentOp,
  type HistoryEntry,
  type IndexMetadata,
  isRealPrompt,
  type LedgerState,
  ledgerTransition,
  type Message,
  type MessagePage,
  type OperationContext,
  OperationFailure,
  type OutboxFrame,
  type PromptBlocked,
  type PromptDeliveryCapability,
  type PromptEvidence,
  type PromptInput,
  type PromptReceipt,
  requestFingerprint,
  type ViewLease,
  type WaitReason,
  type WithdrawReceipt,
} from "@otk/protocol";
import {
  OtkDb,
  pluginPolicyMigrations,
  PluginPolicyStore,
  pluginStorageMigrations,
  PluginStore,
  promptLedgerMigrations,
  PromptLedgerStore,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import { tempDir, test } from "../../support/resources.ts";
import { stub } from "../core/rpc_test.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import type { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import {
  activeAutomationCompetitor,
  automationEvidenceValid,
  automationMatches,
  automationReleasesPayload,
  type AutomationSettlement,
  automationSettlementState,
  type AutomationSnapshot,
  type PluginPrompt,
  pluginPromptPayload,
} from "../../../core/features/prompt-ledger/automation.ts";
import { PromptLedger } from "../../../core/features/prompt-ledger/ledger.ts";
import {
  decideDelivery,
  type SchedulingRecord,
  type SessionFacts,
} from "../../../core/features/prompt-ledger/scheduler.ts";
import { ledgerItem } from "../../../core/features/prompt-ledger/projection.ts";
import { register as registerPrompt } from "../../../core/features/prompt.ts";
import {
  humanPromptHistory,
  register as registerHistory,
} from "../../../core/features/history.ts";
import {
  deliverBodies,
  lookupPromptOrigins,
  messageBodyDigest,
  withEventOrigins,
  withMessageOrigin,
  withPromptOrigins,
} from "../../../core/features/message-bodies.ts";
import { historyEntry as historyFact } from "../../../core/reports/capability-data.ts";
import { register as registerSessions } from "../../../core/features/sessions.ts";
import { fixturePage } from "../../support/message-pages.ts";

const sessionID = "tstv1-automation";
const counts = { blocked: 0, working: 0, finished: 0, unseen: 0 };
const origin = {
  kind: "plugin",
  source: "builtin",
  pluginId: "example",
  label: "Babysitter",
} as const;
const v1: PromptDeliveryCapability = {
  queue: "after-idle",
  steer: false,
  recall: "before-handoff",
  interruptScope: "session-and-task-jobs",
  commandIdentity: true,
  shellPrompt: true,
};
const v2: PromptDeliveryCapability = {
  queue: "native",
  steer: true,
  recall: "native-pending",
  interruptScope: "session-and-attached-work",
  commandIdentity: false,
  shellPrompt: false,
};
function metadata(fields: Partial<IndexMetadata> = {}): IndexMetadata {
  return {
    id: sessionID,
    directory: "/authoritative",
    projectID: "p",
    title: "Test",
    timeCreated: 1,
    timeUpdated: 1,
    archived: false,
    status: "idle",
    activityAuthority: "current",
    activity: { terminal: 10 },
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    ...fields,
  };
}
function snapshot(): AutomationSnapshot {
  return {
    session: { id: sessionID, archived: false },
    entity: {
      kind: "session",
      id: sessionID,
      state: "finished",
      previous: "working",
      counts,
      terminal: 10,
      outcome: "succeeded",
      terminalOrigin: "live",
      evidence: {
        work: false,
        permissions: 0,
        nativePendingPermissions: 0,
        questions: 0,
        descendants: { ...counts, activeWork: 0, pendingInputs: 0 },
        settlement: { id: 10, live: true, outcome: "succeeded", unseen: true },
      },
    },
  };
}
function pluginPrompt(): PluginPrompt {
  return {
    sessionID,
    messageID: ascendingID("msg"),
    text:
      "Are you sure it's time to stop? Should we be working on something instead of completely stopping?",
    selection: {
      agent: "plan",
      model: { provider: "p", model: "m" },
      variant: "high",
    },
    origin,
    automation: {
      expires: "if-not-deliverable",
      source: "builtin",
      pluginId: "example",
      controlId: "babysit",
      occurrenceKey: crypto.randomUUID(),
      settledTerminal: 10,
      policyRevision: 0,
      controlRevision: 1,
    },
  };
}
function tombstone(index: IndexStore): void {
  const entry = index.snapshotEntry(sessionID)!;
  const { turns: _, ...summary } = entry.digest;
  index.applyDigest({
    id: sessionID,
    revision: entry.digest.revision + 1,
    summary,
    turns: { upsert: {}, remove: [] },
    deleted: { at: 1, how: "otk" },
  });
}
type Port = (
  input: PromptInput,
  operation: OperationContext,
) => Promise<PromptReceipt | PromptBlocked | void>;
async function composed(delivery = v2, port?: Port) {
  const db = new OtkDb(await tempDir("plugin-ledger-"), [
    promptLedgerMigrations,
    pluginPolicyMigrations,
    pluginStorageMigrations,
    sessionOwnersMigrations,
  ], { busyms: 1000, backgroundCheckpoint: false });
  const facts = snapshot();
  const policy = new PluginPolicyStore(db);
  const storage = new PluginStore(db);
  db.write((tx) =>
    policy.setControl(
      {
        source: "builtin",
        pluginId: "example",
        controlId: "babysit",
        sessionID,
        enabled: true,
        baselineTerminal: 1,
        updatedAt: 1,
      },
      0,
      tx,
    )
  );
  const posted: PromptInput[] = [];
  const errors: unknown[] = [];
  const settled: AutomationSettlement[] = [];
  const native = stub({
    prompt: {
      delivery,
      prompt: async (input, operation) => {
        assert(operation);
        if (port) return await port(input, operation);
        await operation.beforeEffect();
        await operation.beforePrompt?.();
        operation.progress({ phase: "running", code: "prompt-attempted" });
        posted.push(input);
        return { messageID: input.messageID!, state: "queued" };
      },
      abort: () => Promise.resolve(),
    },
    history: {
      listHistory: () => Promise.resolve([]),
      entry: () => Promise.resolve(undefined),
      attachments: () => Promise.resolve([]),
      attachment: () =>
        Promise.resolve({
          kind: "file",
          source: "upload",
          name: "file",
          mime: "text/plain",
          dataBase64: "",
        }),
    },
  });
  native.core.getSession = () =>
    Promise.resolve({
      directory: "/authoritative",
      title: "T",
      projectID: "p",
      time: { created: 1, updated: 1 },
      ...facts.session,
    });
  const index = new IndexStore();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, native);
  instances.default.connectionState = "connected";
  const ownership = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(ownership, "host");
  const rpc = new RpcRegistry(native, db);
  rpc.bindSessions(instances, ownership);
  index.upsertMetadata(metadata());
  const ledger = new PromptLedger(
    rpc,
    index,
    (cause) => errors.push(cause),
    () => Promise.resolve(true),
  );
  ledger.bindAutomation({
    snapshot: () => facts,
    onAutomationSettled: (event) => settled.push(event),
  });
  const store = new PromptLedgerStore<LedgerState>(db);
  const lane = {
    listenSessionEffectSettled: () => () => {},
    sessionEffectPending: () => false,
    sessionEffect: (
      _principal: string,
      _id: string,
      _signal: AbortSignal,
      run: (wait: <T>(ready: Promise<T>) => Promise<T>) => Promise<unknown>,
    ) => run((ready) => ready),
  } as unknown as RequestCoordinator;
  function admit(input = pluginPrompt()) {
    return db.write((tx) => {
      const effect = policy.recordEffect({
        ...input.automation,
        sessionID,
        messageID: input.messageID,
        state: "admitted",
        proposedAt: 1,
        createdAt: 1,
        updatedAt: 1,
      }, tx);
      assertEquals(effect.messageID, input.messageID);
      return ledger.admitPluginPromptInTx(input, tx);
    });
  }
  return {
    db,
    facts,
    policy,
    storage,
    posted,
    errors,
    settled,
    native,
    index,
    rpc,
    ledger,
    store,
    lane,
    instances,
    ownership,
    admit,
    start: () => ledger.start(lane, "local"),
    row: (id: string) => store.get(sessionID, id)!,
    async [Symbol.asyncDispose]() {
      ledger.close();
      await db.close();
    },
  };
}
async function until(
  read: () => boolean,
  evidence: () => unknown = () => undefined,
): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (read()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert(
    read(),
    `Expected the observable ledger outcome: ${JSON.stringify(evidence())}`,
  );
}
function seed(
  store: PromptLedgerStore<LedgerState>,
  input = pluginPrompt(),
  human = false,
) {
  const body = pluginPromptPayload(input);
  store.admit({
    sessionID,
    messageID: input.messageID,
    intent: "queue",
    createdAt: 1,
    ...body,
    ...(human ? {} : { origin: input.origin, automation: input.automation }),
  });
  return input;
}

test("plugin payload uses host ascending IDs, preserved selection, and canonical native fingerprint only", async () => {
  const input = pluginPrompt(), body = pluginPromptPayload(input);
  assertMatch(input.messageID, /^msg_[a-zA-Z0-9]{20,40}$/);
  assert(input.messageID < ascendingID("msg"));
  const prompt = parseJson(body.payload) as PromptInput;
  assertEquals(prompt.selectionEdits, []);
  assertEquals(prompt.agent, "plan");
  assertEquals(prompt.model, input.selection.model);
  assertEquals(prompt.variant, "high");
  assertEquals(body.fingerprint, await requestFingerprint(body.payload));
  assertEquals("origin" in prompt, false);
  assertEquals("automation" in prompt, false);
  assertEquals(
    pluginPromptPayload({ ...input, origin: { ...origin, label: "Other" } }),
    body,
  );
});

test("plugin admission joins sessionData CAS and plugin_effects atomically and dispatches only after commit", async () => {
  await using app = await composed(v1);
  const input = pluginPrompt();
  assertThrows(
    () =>
      app.db.write((tx) => {
        assert(
          app.storage.setSessionRecordInTx(
            "otk-plugin:builtin:example",
            sessionID,
            "{}",
            0,
            tx,
          ),
        );
        app.policy.recordEffect({
          ...input.automation,
          sessionID,
          messageID: input.messageID,
          state: "admitted",
          proposedAt: 1,
          createdAt: 1,
          updatedAt: 1,
        }, tx);
        assert(app.ledger.admitPluginPromptInTx(input, tx).ok);
        throw new Error("rollback");
      }),
    Error,
    "rollback",
  );
  assertEquals(app.store.get(sessionID, input.messageID), undefined);
  assertEquals(
    app.policy.effect(
      "builtin",
      "example",
      sessionID,
      input.automation.occurrenceKey,
    ),
    undefined,
  );
  assertEquals(
    app.db.write((tx) =>
      app.storage.getInTx(
        "otk-plugin:builtin:example",
        `session:${sessionID}:record`,
        tx,
      )
    ),
    undefined,
  );
  assert(app.admit(input).ok);
  assertEquals(app.ledger.frame(sessionID).items[0].origin, origin);
  app.start();
  await until(() => app.row(input.messageID).state.phase === "accepted");
  assertEquals(app.posted[0].agent, "plan");
  assertEquals(app.posted[0].selectionEdits, []);
  assertEquals(app.errors, []);
});

test("V1 refuses unknown agent or model instead of switching to defaults", async () => {
  for (
    const selection of [{}, { agent: "plan" }, {
      model: { provider: "p", model: "m" },
    }]
  ) {
    await using app = await composed(v1);
    const input = { ...pluginPrompt(), selection };
    const result = app.admit(input);
    assertEquals(result.ok, false);
    assertEquals(!result.ok && result.code, "selection-unknown");
    assertEquals(app.store.get(sessionID, input.messageID), undefined);
  }
});

test("automation evidence distinguishes initial settlement from exact-self-only POST fences", () => {
  const facts = snapshot(), entry = metadata(), own = ascendingID("msg");
  assert(automationEvidenceValid(facts, entry, 10));
  facts.entity.evidence!.settlement = undefined;
  assertEquals(automationEvidenceValid(facts, entry, 10), false);
  assert(automationEvidenceValid(facts, entry, 10, own)); // V2 clears completion.
  Object.assign(facts.entity.evidence!, {
    work: true,
    continuation: true,
    workIDs: [own],
  });
  assert(automationEvidenceValid(facts, entry, 10, own)); // V1 submitted exact ID.
  facts.entity.evidence!.workIDs = [own, "other"];
  assertEquals(automationEvidenceValid(facts, entry, 10, own), false);
  facts.entity.evidence!.workIDs = [];
  assertEquals(automationEvidenceValid(facts, entry, 10, own), false);
  assertEquals(automationEvidenceValid(undefined, entry, 10), false);
});

test("unknown authority accepts proven live settlement while stale authority remains fenced", () => {
  const facts = snapshot();
  const unknown = metadata({ activityAuthority: "unknown" });
  assert(automationEvidenceValid(facts, unknown, 10));
  assertEquals(
    automationEvidenceValid(
      facts,
      metadata({ activityAuthority: "stale" }),
      10,
    ),
    false,
  );
  facts.entity.evidence!.settlement = undefined;
  assertEquals(automationEvidenceValid(facts, unknown, 10), false);
});

test("proven live automation reaches the after-idle native port with unknown metadata authority", async () => {
  await using app = await composed(v1);
  app.index.upsertMetadata(metadata({ activityAuthority: "unknown" }));
  const input = pluginPrompt();
  assert(app.admit(input).ok);
  app.start();
  await until(() =>
    ["accepted", "withdrawn"].includes(app.row(input.messageID).state.phase)
  );
  assertEquals(app.row(input.messageID).state.phase, "accepted");
  assertEquals(app.posted.map((prompt) => prompt.messageID), [input.messageID]);
  assertEquals(app.errors, []);
});

test("automation scheduling consumes eligible settlement without bypassing upstream guards or changing human scheduling", () => {
  const record: SchedulingRecord = {
    messageID: "automation",
    intent: "queue",
    automation: true,
    state: { phase: "admitted" },
  };
  const facts: SessionFacts = {
    connected: true,
    available: true,
    metadata: metadata({ activityAuthority: "unknown" }),
    automationEligible: true,
  };
  assertEquals(decideDelivery(record, [], v1, facts), {
    kind: "hand",
    mode: "idle",
  });
  assertEquals(
    decideDelivery({ ...record, automation: false }, [], v1, facts),
    {
      kind: "hold",
      reason: "activity-unknown",
    },
  );
  assertEquals(
    decideDelivery(record, [], v1, { ...facts, automationEligible: false }),
    {
      kind: "hold",
      reason: "activity-unknown",
    },
  );
  const guards: [
    Partial<SessionFacts>,
    SchedulingRecord[],
    SchedulingRecord["blocker"],
    WaitReason,
  ][] = [
    [{ connected: false }, [], undefined, "disconnected"],
    [{ available: false }, [], undefined, "session-unavailable"],
    [
      { metadata: metadata({ deleted: { at: 1, how: "otk" } }) },
      [],
      undefined,
      "session-unavailable",
    ],
    [
      {},
      [{
        ...record,
        messageID: "earlier",
        state: { phase: "handed", evidence: "in-flight" },
      }],
      undefined,
      "earlier-prompt",
    ],
    [{}, [{ ...record, messageID: "earlier" }], undefined, "earlier-prompt"],
    [
      {
        metadata: metadata({
          attention: { ...metadata().attention, questions: 1 },
        }),
      },
      [],
      undefined,
      "waiting-for-user",
    ],
    [{}, [], { reason: "selection-change", since: 0 }, "selection-change"],
  ];
  for (const [changes, earlier, blocker, reason] of guards) {
    assertEquals(
      decideDelivery({ ...record, blocker }, earlier, v1, {
        ...facts,
        ...changes,
      }),
      {
        kind: "hold",
        reason,
      },
    );
  }
});

test("active competitors exclude old failed, stopped and unknown human rows", async () => {
  for (
    const state of [
      { phase: "settled", result: "failed", reason: "failed" },
      {
        phase: "settled",
        result: "failed",
        reason: "Stopped before it started.",
      },
      { phase: "unknown", evidence: "no-receipt" },
    ] as LedgerState[]
  ) {
    await using app = await composed();
    const old = seed(app.store, pluginPrompt(), true);
    app.store.apply(app.row(old.messageID), state, { release: false });
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.start();
    await until(() => app.posted.length === 1);
    assertEquals(app.posted[0].messageID, input.messageID);
  }
  for (
    const state of [
      { phase: "admitted" },
      { phase: "waiting", reason: "current-reply" },
      { phase: "handed", evidence: "in-flight" },
      { phase: "accepted", evidence: "native-inbox" },
    ] as LedgerState[]
  ) {
    assert(activeAutomationCompetitor(state));
    await using app = await composed();
    const old = seed(app.store, pluginPrompt(), true);
    app.store.apply(app.row(old.messageID), state, { release: false });
    assertEquals(app.admit().ok, false);
  }
});

test("staged revert refuses automation but does not block the normal user prompt path", async () => {
  await using app = await composed();
  app.facts.session.revert = {
    boundaryID: "boundary",
    messageIDs: [],
    files: [],
  };
  assertEquals(app.admit().ok, false);
  const input = pluginPrompt();
  await app.rpc.dispatch("session.outbox.enqueue", {
    ...parseJson(pluginPromptPayload(input).payload) as object,
    origin,
    branchScope: { profile: "00000000-0000-4000-8000-000000000001" },
  });
  assertEquals(app.row(input.messageID).origin, undefined); // RPC cannot claim trusted attribution.
  app.start();
  await until(
    () => app.posted.length === 1,
    () => ({ row: app.row(input.messageID), errors: app.errors.map(String) }),
  );
  assertEquals(app.posted[0].messageID, input.messageID);
});

test("admission fails closed for missing evidence, hierarchy, archive, deletion, migration, control and policy", async () => {
  const invalidators: ((app: Awaited<ReturnType<typeof composed>>) => void)[] =
    [
      (app) => {
        app.facts.entity.terminal = 11;
      },
      (app) => {
        app.facts.session.parentID = "parent";
      },
      (app) => {
        app.index.upsertMetadata(metadata({ archived: true }));
      },
      (app) => {
        tombstone(app.index);
      },
      (app) => {
        app.rpc.migrating.begin([sessionID]);
      },
      (app) => {
        app.facts.entity.evidence!.nativePendingPermissions = 1;
      },
      (app) => {
        app.facts.entity.evidence!.questions = 1;
      },
      (app) => {
        app.facts.entity.evidence!.descendants.activeWork = 1;
      },
      (app) => {
        app.facts.entity.evidence!.descendants.pendingInputs = 1;
      },
      (app) => {
        app.db.write((tx) =>
          app.policy.setControl(
            { ...app.policy.controls(sessionID)[0], enabled: false },
            1,
            tx,
          )
        );
      },
      (app) => {
        app.db.write((tx) =>
          app.policy.setPolicy({
            source: "builtin",
            pluginId: "example",
            enabled: false,
            updatedAt: 1,
          }, tx)
        );
      },
      (app) => {
        app.db.write((tx) =>
          app.policy.setPolicy({
            source: "user",
            pluginId: "example",
            enabled: true,
            updatedAt: 1,
          }, tx)
        );
      },
    ];
  for (const invalidate of invalidators) {
    await using app = await composed();
    invalidate(app);
    assertEquals(app.admit().ok, false, invalidate.toString());
  }
});

for (const delivery of [v1, v2]) {
  test(`non-self-vetoing ${delivery.queue} POST fence accepts own admission without settlement`, async () => {
    const app: Awaited<ReturnType<typeof composed>> = await composed(
      delivery,
      async (input, operation) => {
        app.facts.entity.evidence!.settlement = undefined;
        if (delivery === v1) {
          Object.assign(app.facts.entity.evidence!, {
            work: true,
            workIDs: [input.messageID!],
            continuation: true,
          });
        }
        await operation.beforeEffect();
        await operation.beforePrompt?.();
        app.posted.push(input);
        return { messageID: input.messageID!, state: "queued" };
      },
    );
    await using owned = app;
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.start();
    await until(() => app.posted.length === 1);
    assertEquals(app.row(input.messageID).state.phase, "accepted");
    assertEquals(app.settled.map(({ state }) => state), ["delivered"]);
    assertEquals(owned.errors, []);
  });
}

test("final independent invalidators cause atomic handed -> deferred -> withdrawn expired, never POST", async () => {
  const invalidators:
    ((app: Awaited<ReturnType<typeof composed>>) => void | Promise<void>)[] = [
      (app) => {
        app.facts.entity.terminal = 11;
      },
      (app) => {
        app.facts.session.revert = {
          boundaryID: "b",
          messageIDs: [],
          files: [],
        };
      },
      (app) => {
        app.native.core.getSession = () =>
          Promise.resolve({
            ...app.facts.session,
            directory: "/authoritative",
            title: "T",
            projectID: "p",
            time: { created: 1, updated: 1 },
            revert: { boundaryID: "native-only", messageIDs: [], files: [] },
          });
      },
      (app) => {
        app.index.upsertMetadata(metadata({ archived: true }));
      },
      (app) => {
        tombstone(app.index);
      },
      (app) => {
        app.rpc.migrating.begin([sessionID]);
      },
      (app) => {
        app.facts.entity.evidence!.nativePendingPermissions = 1;
      },
      (app) => {
        app.facts.entity.evidence!.questions = 1;
      },
      (app) => {
        app.facts.entity.evidence!.permissionSlotHeld = true;
      },
      (app) => {
        app.facts.entity.evidence!.descendants.activeWork = 1;
      },
      (app) => {
        app.facts.entity.evidence!.descendants.pendingInputs = 1;
      },
      (app) => {
        Object.assign(app.facts.entity.evidence!, {
          work: true,
          nativeRun: true,
          workIDs: ["native"],
        });
      },
      (app) => {
        Object.assign(app.facts.entity.evidence!, {
          work: true,
          workIDs: ["unrelated"],
        });
      },
      (app) => {
        app.rpc.notifySessionActivity("session.abort", sessionID);
      },
      (app) => {
        app.db.write((tx) =>
          app.policy.setControl(
            { ...app.policy.controls(sessionID)[0], enabled: true },
            1,
            tx,
          )
        );
      },
      (app) => {
        app.db.write((tx) =>
          app.policy.setPolicy({
            source: "builtin",
            pluginId: "example",
            enabled: true,
            updatedAt: 2,
          }, tx)
        );
      },
      async (app) => {
        const input = pluginPrompt();
        await app.rpc.dispatch(
          "session.outbox.enqueue",
          parseJson(pluginPromptPayload(input).payload),
        );
      },
      (app) => {
        app.ledger.withdrawAutomation(sessionID, {
          source: "builtin",
          pluginId: "example",
          controlId: "babysit",
        });
      },
    ];
  for (const invalidate of invalidators) {
    const app: Awaited<ReturnType<typeof composed>> = await composed(
      v2,
      async (input, operation) => {
        if (!app.row(input.messageID!).automation) {
          return { messageID: input.messageID!, state: "queued" };
        }
        await operation.beforeEffect();
        await invalidate(app);
        await operation.beforePrompt?.();
        app.posted.push(input);
        return { messageID: input.messageID!, state: "queued" };
      },
    );
    await using _owned = app;
    app.db.connection.exec(
      "CREATE TABLE transitions (phase TEXT); CREATE TRIGGER record_phase AFTER UPDATE OF phase ON prompt_ledger WHEN new.automation_json IS NOT NULL BEGIN INSERT INTO transitions VALUES (new.phase); END",
    );
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.start();
    await until(
      () => app.row(input.messageID).state.phase === "withdrawn",
      () => ({
        invalidator: invalidate.toString(),
        row: app.row(input.messageID),
        errors: app.errors.map(String),
        posted: app.posted,
      }),
    );
    assertEquals(app.row(input.messageID).state, {
      phase: "withdrawn",
      by: "expired",
    });
    assertEquals(app.row(input.messageID).payloadRef, null);
    assertEquals(
      app.posted.filter(({ messageID }) => messageID === input.messageID),
      [],
    );
    assertEquals(
      app.db.connection.prepare("SELECT phase FROM transitions LIMIT 3").all()
        .map(({ phase }) => phase),
      ["handed", "waiting", "withdrawn"],
    );
    assertEquals(
      app.settled.find(({ messageID }) => messageID === input.messageID)?.state,
      "withdrawn",
    );
    assertEquals(
      app.policy.effect(
        "builtin",
        "example",
        sessionID,
        input.automation.occurrenceKey,
      )?.state,
      "withdrawn",
    );
  }
  assertEquals(
    ledgerTransition({ phase: "handed", evidence: "in-flight" }, {
      type: "withdrawn",
      by: "expired",
    }),
    { phase: "handed", evidence: "in-flight" },
  );
});

test("hold before dispatch and native no-admission deferral immediately expire instead of queueing", async () => {
  for (const hold of ["disconnect", "operation", "native"] as const) {
    await using app = await composed(
      v2,
      (input) =>
        Promise.resolve({
          messageID: input.messageID!,
          state: "blocked",
          blocker: "selection-needs-idle",
        }),
    );
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    if (hold === "disconnect") {
      app.instances.default.connectionState = "reconnecting";
    }
    if (hold === "operation") app.lane.sessionEffectPending = () => true;
    app.start();
    await until(() => app.row(input.messageID).state.phase === "withdrawn");
    assertEquals(app.row(input.messageID).payloadRef, null);
    assertEquals(app.ledger.hasPending(sessionID), false);
    assertEquals(app.settled.map(({ state }) => state), ["withdrawn"]);
  }
});

test("Off and session.abort withdraw admitted/waiting automation without touching human input or accepted native rows", async () => {
  for (const abort of [false, true]) {
    await using app = await composed();
    const automation = seed(app.store);
    app.store.apply(app.row(automation.messageID), {
      phase: "waiting",
      reason: "current-reply",
    }, { release: false });
    const human = seed(app.store, pluginPrompt(), true);
    const accepted = seed(app.store);
    app.store.apply(app.row(accepted.messageID), {
      phase: "accepted",
      evidence: "native-inbox",
    }, { release: false });
    if (abort) {
      app.native.capabilities.prompt!.abort = () => {
        assertEquals(app.row(automation.messageID).state.phase, "withdrawn");
        assertEquals(app.row(human.messageID).state.phase, "admitted");
        return Promise.resolve();
      };
      registerPrompt(app.rpc);
      await app.rpc.dispatch("session.abort", { sessionID });
    } else app.ledger.withdrawAutomation(sessionID);
    assertEquals(app.row(automation.messageID).state, {
      phase: "withdrawn",
      by: "expired",
    });
    assertEquals(app.row(human.messageID).state.phase, "admitted");
    assert(app.row(human.messageID).payloadRef);
    assertEquals(app.row(accepted.messageID).state.phase, "accepted");
    assert(app.row(accepted.messageID).payloadRef);
  }
});

test("filtered automation withdrawal preserves other plugin controls and human rows", async () => {
  await using app = await composed();
  const first = seed(app.store);
  const second = pluginPrompt();
  second.origin = { ...second.origin, pluginId: "other" };
  second.automation = { ...second.automation, pluginId: "other" };
  seed(app.store, second);
  const human = seed(app.store, pluginPrompt(), true);
  app.ledger.withdrawAutomation(sessionID, {
    source: "builtin",
    pluginId: "example",
    controlId: "babysit",
  });
  assertEquals(app.row(first.messageID).state, {
    phase: "withdrawn",
    by: "expired",
  });
  assertEquals(app.row(second.messageID).state.phase, "admitted");
  assert(app.row(second.messageID).payloadRef);
  assertEquals(app.row(human.messageID).state.phase, "admitted");
});

test("beforeEffect rejects an intervening terminal before any native POST", async () => {
  const app: Awaited<ReturnType<typeof composed>> = await composed(
    v2,
    async (input, operation) => {
      app.facts.entity.terminal = 11;
      await operation.beforeEffect();
      app.posted.push(input);
      return { messageID: input.messageID!, state: "queued" };
    },
  );
  await using _owned = app;
  const input = pluginPrompt();
  assert(app.admit(input).ok);
  app.start();
  await until(() => app.row(input.messageID).state.phase === "withdrawn");
  assertEquals(app.posted, []);
  assertEquals(app.row(input.messageID).payloadRef, null);
});

test("startup expiry touches only local automation; interrupted handed reconciles unknown and releases its input", async () => {
  await using app = await composed();
  const admitted = seed(app.store),
    waiting = seed(app.store),
    handed = seed(app.store),
    acknowledged = seed(app.store),
    accepted = seed(app.store),
    human = seed(app.store, pluginPrompt(), true);
  for (
    const [input, state] of [
      [waiting, { phase: "waiting", reason: "current-reply" }],
      [handed, { phase: "handed", evidence: "in-flight" }],
      [acknowledged, { phase: "handed", evidence: "acknowledged" }],
      [accepted, { phase: "accepted", evidence: "native-inbox" }],
    ] as const
  ) app.store.apply(app.row(input.messageID), state, { release: false });
  app.db.write((tx) => app.store.withdrawExpiredAutomationOnStartup(tx));
  for (const input of [admitted, waiting]) {
    assertEquals(app.row(input.messageID).state, {
      phase: "withdrawn",
      by: "expired",
    });
    assertEquals(app.row(input.messageID).payloadRef, null);
  }
  assertEquals(app.row(handed.messageID).state.phase, "handed");
  assert(app.row(handed.messageID).payloadRef);
  const restartLocal = seed(app.store);
  app.db.write((tx) =>
    app.policy.recordEffect({
      ...restartLocal.automation,
      sessionID,
      messageID: restartLocal.messageID,
      state: "admitted",
      proposedAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }, tx)
  );
  app.ledger.close();
  const recovered = new PromptLedger(
    new RpcRegistry(app.native, app.db),
    app.index,
  );
  const settled: AutomationSettlement[] = [];
  recovered.bindAutomation({
    snapshot: () => app.facts,
    onAutomationSettled: (event) => settled.push(event),
  });
  recovered.close();
  assertEquals(app.row(restartLocal.messageID).state, {
    phase: "withdrawn",
    by: "expired",
  });
  assertEquals(
    app.policy.effect(
      "builtin",
      "example",
      sessionID,
      restartLocal.automation.occurrenceKey,
    )?.state,
    "withdrawn",
  );
  assertEquals(
    settled.find(({ messageID }) => messageID === restartLocal.messageID)
      ?.state,
    "withdrawn",
  );
  assertEquals(
    settled.find(({ messageID }) => messageID === handed.messageID)?.state,
    "unknown",
  );
  assertEquals(app.row(handed.messageID).state, {
    phase: "unknown",
    evidence: "handoff-interrupted",
  });
  assertEquals(app.row(handed.messageID).payloadRef, null);
  assertEquals(app.row(acknowledged.messageID).state.phase, "handed");
  assertEquals(app.row(accepted.messageID).state.phase, "accepted");
  assertEquals(app.row(human.messageID).state.phase, "admitted");
  assert(app.row(human.messageID).payloadRef);
});

test("payload-free unknown automation accepts a queued native receipt without reacquiring input", async () => {
  await using app = await composed(
    v2,
    () => Promise.reject(new Error("lost receipt")),
  );
  const input = pluginPrompt();
  assert(app.admit(input).ok);
  app.start();
  await until(() => app.row(input.messageID).state.phase === "unknown");
  assertEquals(app.row(input.messageID).payloadRef, null);
  const evidence = {
    state: "present" as const,
    receipt: { messageID: input.messageID, state: "queued" as const },
  };
  const observing = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<typeof evidence>();
  let checked = false;
  app.native.capabilities.prompt!.checkSubmission = () => {
    if (!checked) {
      checked = true;
      return Promise.resolve(evidence);
    }
    observing.resolve();
    return queued.promise;
  };
  assertEquals(
    await app.rpc.dispatch("session.outbox.check", {
      sessionID,
      messageID: input.messageID,
    }),
    evidence,
  );
  assertEquals(app.row(input.messageID).state, {
    phase: "accepted",
    evidence: "native-inbox",
  });
  assertEquals(app.row(input.messageID).payloadRef, null);
  assertEquals(app.row(input.messageID).origin, input.origin);
  assertEquals(app.settled.map(({ state }) => state), ["unknown", "delivered"]);
  assertEquals(
    app.policy.effect(
      "builtin",
      "example",
      sessionID,
      input.automation.occurrenceKey,
    )?.state,
    "delivered",
  );
  assert(app.ledger.hasPending(sessionID));
  assertEquals(app.store.sessions(), [sessionID]);
  assertEquals(
    app.store.live(sessionID).map(({ messageID }) => messageID),
    [input.messageID],
  );
  assertEquals(app.ledger.frame(sessionID).items[0].state.phase, "accepted");
  app.ledger.storageRecovered();
  await observing.promise;
  app.native.capabilities.prompt!.checkSubmission = () =>
    Promise.resolve({
      state: "present",
      receipt: { messageID: input.messageID, state: "started" },
    });
  app.ledger.storageRecovered();
  // Let the pulse enter #advance and resume its hydration await while the
  // prior observation is held. Its completion must re-observe the dirty row.
  await Promise.resolve();
  await Promise.resolve();
  queued.resolve(evidence);
  await until(() => app.row(input.messageID).state.phase === "started");
  assertEquals(app.row(input.messageID).payloadRef, null);
  assertEquals(app.store.sessions(), []);
  assertEquals(app.ledger.hasPending(sessionID), false);
  assertEquals(app.errors, []);
});

test("failed and unknown automation release payload immediately, settle effects, never offer Recover draft or block drains", async () => {
  for (
    const failure of [
      new OperationFailure("rejected", "bad", undefined),
      new Error("lost receipt"),
    ]
  ) {
    await using app = await composed(v2, () => Promise.reject(failure));
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    const reference = app.row(input.messageID).payloadRef;
    app.start();
    await until(() => app.settled.length > 0);
    const row = app.row(input.messageID);
    assertEquals(row.payloadRef, null);
    assertThrows(
      () => app.store.readPayload({ payloadRef: reference }),
      Deno.errors.NotFound,
    );
    assertEquals(app.ledger.frame(sessionID).items, []);
    await until(() => !app.ledger.hasPending(sessionID));
    const state = failure instanceof OperationFailure ? "failed" : "unknown";
    assertEquals(app.settled.map(({ state }) => state), [state]);
    assertEquals(
      app.policy.effect(
        "builtin",
        "example",
        sessionID,
        input.automation.occurrenceKey,
      )?.state,
      state,
    );
    assert(automationReleasesPayload(row.state));
    const item = ledgerItem(row, [], {
      idle: true,
      checkable: true,
      delivery: v2,
    });
    assertEquals(item.recallable, undefined);
    assertEquals(item.resendable, undefined);
  }
});

test("live upserts receive durable origin without changing context or existing attribution", () => {
  const message: Message = {
    id: "live-prompt",
    sessionID,
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const calls: (readonly string[])[] = [];
  const lookup = (ids: readonly string[]) => {
    calls.push(ids);
    return new Map([[message.id, origin]]);
  };
  const event: ContentOp = { op: "message.upsert", message, restart: true };
  const attributed = withMessageOrigin(event, lookup);
  assertEquals(attributed, {
    ...event,
    message: { ...message, origin },
  });
  assertEquals(calls, [[message.id]]);
  assertEquals(message.origin, undefined);
  calls.length = 0;
  const untouched: ContentOp[] = [
    { op: "message.remove", messageID: message.id },
    { op: "message.upsert", message: { ...message, role: "context" } },
    {
      op: "message.upsert",
      message: { ...message, origin: { ...origin, label: "Existing" } },
    },
    ...([
      "synthetic",
      "system",
      "skill",
      "shell",
      "compaction",
      "external",
    ] as const)
      .map((kind): ContentOp => ({
        op: "message.upsert",
        message: { ...message, origin: kind },
      })),
  ];
  for (const item of untouched) {
    assertStrictEquals(withMessageOrigin(item, lookup), item);
  }
  assertEquals(calls, []);
  assertStrictEquals(withMessageOrigin(event, () => new Map()), event);
});

test("lookupPromptOrigins skips empty batches and preserves a successful origin map", () => {
  const origins = new Map([["prompt", origin]]);
  assertStrictEquals(lookupPromptOrigins(["prompt"], () => origins), origins);
  assertEquals(
    lookupPromptOrigins([], () => {
      throw new Error("empty origins must not read storage");
    }).size,
    0,
  );
});

for (
  const error of [new Error("SQLITE_BUSY"), new SyntaxError("Invalid JSON")]
) {
  test(`origin lookup ${error.name} cannot drop live, replay, page or catchup prompts`, () => {
    const message: Message = {
      id: "fault-prompt",
      sessionID,
      role: "user",
      time: { created: 1 },
      parts: [{
        id: "text",
        kind: "text",
        blocks: [{ b: "paragraph", inline: [{ i: "text", text: "Keep me" }] }],
        synthetic: false,
      }],
    };
    const event: ContentOp = { op: "message.upsert", message };
    const events: ClockedContent[] = [{
      clock: { epoch: "fault", seq: 1 },
      event,
    }];
    function throwingLookup(): never {
      throw error;
    }
    assertStrictEquals(withMessageOrigin(event, throwingLookup), event);
    assertStrictEquals(withEventOrigins(events, throwingLookup), events);
    const page = { items: [message], catchup: events };
    assertEquals(withPromptOrigins(page, throwingLookup), page);
    assertEquals(
      deliverBodies(page, undefined, { originsByMessageIDs: throwingLookup }),
      page,
    );
    assertEquals(message.origin, undefined);
  });
}

test("resume event origins use one batch without mutating input or replacing unchanged events", () => {
  const message: Message = {
    id: "resumed-prompt",
    sessionID,
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const ops: ContentOp[] = [
    { op: "message.upsert", message },
    { op: "message.upsert", message: { ...message, id: "second" } },
    { op: "message.upsert", message },
    { op: "message.upsert", message: { ...message, id: "human" } },
    { op: "message.remove", messageID: message.id },
    { op: "message.upsert", message: { ...message, role: "context" } },
    { op: "message.upsert", message: { ...message, origin } },
    ...([
      "synthetic",
      "system",
      "skill",
      "shell",
      "compaction",
      "external",
    ] as const).map((kind): ContentOp => ({
      op: "message.upsert",
      message: { ...message, origin: kind },
    })),
  ];
  const events: readonly ClockedContent[] = Object.freeze(
    ops.map((event, seq) => ({ clock: { epoch: "resume", seq }, event })),
  );
  const before = JSON.stringify(events);
  const calls: (readonly string[])[] = [];
  const attributed = withEventOrigins(events, (ids) => {
    calls.push(ids);
    return new Map([[message.id, origin], ["second", origin]]);
  });
  assertEquals(calls, [[message.id, "second", "human"]]);
  assertEquals(JSON.stringify(events), before);
  for (const [index, item] of attributed.entries()) {
    assertStrictEquals(item.clock, events[index].clock);
    if (index < 3) {
      const event = events[index].event;
      assert(event.op === "message.upsert");
      assert(event.message.role === "user");
      assertEquals(item.event, {
        ...event,
        message: { ...event.message, origin },
      });
    } else assertStrictEquals(item, events[index]);
  }
  assertStrictEquals(withEventOrigins(events, () => new Map()), events);
  const unchanged = events.slice(4);
  assertStrictEquals(
    withEventOrigins(unchanged, () => {
      throw new Error("Unchanged replay must not query durable origins");
    }),
    unchanged,
  );
});

test("origin survives payload release and reload, joins transcript and catchup before known-body digests", async () => {
  await using app = await composed();
  const input = seed(app.store);
  app.store.apply(app.row(input.messageID), {
    phase: "withdrawn",
    by: "expired",
  }, { release: true });
  const store = new PromptLedgerStore(app.db);
  const message: Message = {
    id: input.messageID,
    sessionID,
    role: "user",
    time: { created: 1 },
    parts: [],
  };
  const value = {
    items: [message],
    catchup: [{
      event: { op: "message.upsert" as const, message },
      clock: { epoch: "test", seq: 1 },
    }],
  };
  const lookup = (ids: readonly string[]) => store.originsByMessageIDs(ids);
  assertEquals(lookup([input.messageID, "human"]).get(input.messageID), origin);
  assertEquals(
    withMessageOrigin({ op: "message.upsert", message }, lookup),
    { op: "message.upsert", message: { ...message, origin } },
  );
  const attributed = withPromptOrigins(value, lookup);
  assertEquals(
    attributed.items[0].role === "user" && attributed.items[0].origin,
    origin,
  );
  assert(isRealPrompt(attributed.items[0]));
  assertEquals(attributed.catchup[0].event.message, attributed.items[0]);
  const staleDigest = messageBodyDigest(message);
  assertEquals(
    deliverBodies(value, [[message.id, staleDigest]], {
      originsByMessageIDs: lookup,
    }).items.length,
    1,
  );
  const digest = messageBodyDigest(attributed.items[0]);
  assertEquals(
    deliverBodies(value, [[message.id, digest]], {
      originsByMessageIDs: lookup,
    }).items,
    [],
  );
  app.native.core.listMessages = () =>
    Promise.resolve(fixturePage(sessionID, [message]));
  registerSessions(
    app.rpc,
    app.native,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    lookup,
  );
  const page = await app.rpc.dispatch("session.messages", {
    sessionID,
  }) as MessagePage;
  assertEquals(page.items[0].role === "user" && page.items[0].origin, origin);
});

test("prompt-history excludes plugin recall but exact branch capture retains plugin prompts", async () => {
  await using app = await composed();
  const input = seed(app.store);
  app.store.apply(app.row(input.messageID), {
    phase: "withdrawn",
    by: "expired",
  }, { release: true });
  const rows: HistoryEntry[] = [
    {
      messageID: input.messageID,
      input: input.text,
      mode: "normal",
      parts: [],
      time: 3,
    },
    {
      messageID: "human",
      input: input.text,
      mode: "normal",
      parts: [],
      time: 2,
    },
    { input: "legacy", mode: "normal", parts: [], time: 1 },
  ];
  assertEquals(humanPromptHistory(rows, app.store), rows.slice(1));
  app.native.capabilities.history!.listHistory = () => Promise.resolve(rows);
  app.native.capabilities.history!.entry = () => Promise.resolve(rows[0]);
  registerHistory(app.rpc, undefined, app.store);
  assertEquals(await app.rpc.dispatch("history.list", {}), rows.slice(1));
  assertEquals(
    await app.rpc.dispatch("history.prompt", {
      sessionID,
      messageID: input.messageID,
    }),
    rows[0],
  );
  // Do not collapse a human from another owner into the excluded plugin row.
  app.native.capabilities.history!.listHistory = () =>
    Promise.resolve(rows.slice(0, 1));
  const second = stub({
    history: {
      ...app.native.capabilities.history!,
      listHistory: () => Promise.resolve(rows.slice(1)),
    },
  });
  app.instances.add({ id: "second", kind: "stub" }, second).connectionState =
    "connected";
  assertEquals(await app.rpc.dispatch("history.list", {}), rows.slice(1));
  const fact = {
    messageID: input.messageID,
    input: input.text,
    mode: "normal",
    parts: [],
    time: 1,
  };
  assertEquals(historyFact(fact).messageID, input.messageID);
});

test("004 -> 005 upgrades human custody and indexes without weakening its strict CHECK", async () => {
  const root = await tempDir("ledger-upgrade-");
  let db = new OtkDb(root, [{
    ...promptLedgerMigrations,
    migrations: promptLedgerMigrations.migrations.filter(({ version }) =>
      version <= 4
    ),
  }], { busyms: 1000, backgroundCheckpoint: false });
  // The old schema has no metadata columns; use the exact legacy row shape.
  db.connection.prepare(
    "INSERT INTO prompt_ledger(session_id,message_id,intent,created_at,fingerprint,payload,phase,state,kind,linked_to,branch_scope,consent_boundary) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
  )
    .run(
      sessionID,
      "old",
      "queue",
      1,
      "fingerprint",
      "legacy inline payload",
      "unknown",
      '{"phase":"unknown","evidence":"no-receipt"}',
      "command",
      "predecessor",
      "owner",
      "consent",
    );
  await db.close();
  db = new OtkDb(root, [promptLedgerMigrations], {
    busyms: 1000,
    backgroundCheckpoint: false,
  });
  try {
    const row = new PromptLedgerStore(db).get(sessionID, "old")!;
    assertEquals(row.payloadRef, "legacy inline payload");
    assertEquals(row.kind, "command");
    assertEquals(row.linkedTo, "predecessor");
    assertEquals(row.branchScope, "owner");
    assertEquals(row.consentBoundary, "consent");
    assertEquals(row.origin, undefined);
    assertEquals(row.automation, undefined);
    assertThrows(() =>
      db.connection.exec(
        "UPDATE prompt_ledger SET payload=NULL WHERE message_id='old'",
      )
    );
    db.connection.exec(
      'UPDATE prompt_ledger SET phase=\'settled\',state=\'{"phase":"settled","result":"failed","reason":"no"}\' WHERE message_id=\'old\'',
    );
    assertThrows(() =>
      db.connection.exec(
        "UPDATE prompt_ledger SET payload=NULL WHERE message_id='old'",
      )
    );
    const indexes = db.connection.prepare("PRAGMA index_list(prompt_ledger)")
      .all().map(({ name }) => name);
    for (
      const index of [
        "prompt_ledger_live",
        "prompt_ledger_link",
        "prompt_ledger_message",
      ]
    ) assert(indexes.includes(index));
  } finally {
    await db.close();
  }
});

test("automation helpers retain exact metadata filtering and settlement state semantics", () => {
  assertEquals(automationSettlementState({ phase: "admitted" }), undefined);
  assertEquals(
    automationSettlementState({ phase: "handed", evidence: "in-flight" }),
    undefined,
  );
  assertEquals(
    automationSettlementState({ phase: "handed", evidence: "acknowledged" }),
    "delivered",
  );
  assertEquals(
    automationSettlementState({ phase: "started", evidence: "native-reply" }),
    "delivered",
  );
  const input = pluginPrompt();
  const row = {
    ...input,
    kind: "prompt" as const,
    createdAt: 1,
    fingerprint: "",
    payloadRef: null,
    state: { phase: "withdrawn" as const, by: "expired" as const },
    branchScope: null,
    blockedBoundary: null,
    consentBoundary: null,
    linkedTo: null,
    intent: "queue" as const,
  };
  assert(automationMatches(row, { source: "builtin", controlId: "babysit" }));
  assertEquals(automationMatches(row, { source: "user" }), false);
  assertEquals(automationMatches({ ...row, automation: undefined }, {}), false);
  assertEquals(
    automationReleasesPayload({ phase: "accepted", evidence: "native-inbox" }),
    false,
  );
});

test("2.461: session.withdraw retires payload-bearing and payload-free accepted automation", async () => {
  for (const releasePayload of [false, true]) {
    for (
      const receipt of [
        { state: "withdrawn" },
        { state: "absent" },
      ] as WithdrawReceipt[]
    ) {
      await using app = await composed(v2);
      const settledSessions: string[] = [];
      app.ledger.observeSettlement((id) => settledSessions.push(id));
      app.native.capabilities.prompt!.withdraw = () => Promise.resolve(receipt);
      registerPrompt(app.rpc, undefined, app.ledger);

      const input = pluginPrompt();
      assert(app.admit(input).ok);
      app.store.apply(app.row(input.messageID), {
        phase: "accepted",
        evidence: "native-inbox",
      }, { release: releasePayload });
      assertEquals(
        app.row(input.messageID).payloadRef === null,
        releasePayload,
      );
      assert(app.ledger.hasPending(sessionID));
      assertEquals(app.admit().ok, false);

      assertEquals(
        await app.rpc.dispatch("session.withdraw", {
          sessionID,
          messageID: input.messageID,
        }),
        receipt,
      );

      assertEquals(app.row(input.messageID).state, {
        phase: "withdrawn",
        by: "native-cancel",
      });
      assertEquals(app.row(input.messageID).payloadRef, null);
      assertEquals(app.ledger.hasPending(sessionID), false);
      assert(settledSessions.includes(sessionID));
      assertEquals(
        app.policy.effect(
          "builtin",
          "example",
          sessionID,
          input.automation.occurrenceKey,
        )?.state,
        "withdrawn",
      );
      assertEquals(
        app.settled.findLast(({ messageID }) => messageID === input.messageID)
          ?.state,
        "withdrawn",
      );
      assert(app.admit().ok);
      assertEquals(app.errors, []);
    }
  }
});

test("2.461: passive exact observation via message.remove and restart retires absent accepted automation", async () => {
  await using app = await composed(v2);
  let evidence: PromptEvidence = { state: "unavailable" };
  let checks = 0;
  app.native.capabilities.prompt!.checkSubmission = () => {
    checks++;
    return Promise.resolve(evidence);
  };
  const frames: OutboxFrame[] = [];
  const settledSessions: string[] = [];
  const unlistenFrames = app.ledger.open(() =>
    ({ selected: sessionID }) as unknown as ViewLease
  ).listen((frame) => frames.push(frame as OutboxFrame));
  const unlistenSettled = app.ledger.observeSettlement((id) =>
    settledSessions.push(id)
  );
  try {
    const first = pluginPrompt();
    assert(app.admit(first).ok);
    app.start();
    await until(() => app.row(first.messageID).state.phase === "accepted");

    // Unavailable exact check keeps accepted custody intact.
    app.ledger.content(sessionID, {
      op: "message.remove",
      messageID: first.messageID,
    });
    await until(() => checks >= 1);
    assertEquals(app.row(first.messageID).state, {
      phase: "accepted",
      evidence: "native-inbox",
    });

    // Definite absence via message.remove retires accepted automation cleanly.
    evidence = { state: "absent" };
    app.ledger.content(sessionID, {
      op: "message.remove",
      messageID: first.messageID,
    });
    await until(() => app.row(first.messageID).state.phase === "withdrawn");
    assertEquals(app.row(first.messageID).state, {
      phase: "withdrawn",
      by: "native-cancel",
    });
    assertEquals(app.row(first.messageID).payloadRef, null);
    assertEquals(app.ledger.hasPending(sessionID), false);
    assert(settledSessions.includes(sessionID));
    assert(
      frames.some((frame) =>
        frame.settled?.some((entry) =>
          entry.messageID === first.messageID &&
          entry.state.phase === "withdrawn" &&
          entry.state.by === "native-cancel"
        )
      ),
    );
    assertEquals(
      app.policy.effect(
        "builtin",
        "example",
        sessionID,
        first.automation.occurrenceKey,
      )?.state,
      "withdrawn",
    );
    assertEquals(
      app.settled.findLast(({ messageID }) => messageID === first.messageID)
        ?.state,
      "withdrawn",
    );

    // Fresh automation admits immediately; test restart reconciliation on it.
    evidence = { state: "unavailable" };
    const second = pluginPrompt();
    assert(app.admit(second).ok);
    await until(() => app.row(second.messageID).state.phase === "accepted");

    app.ledger.close();
    evidence = { state: "absent" };
    const restartedRpc = new RpcRegistry(app.native, app.db);
    restartedRpc.bindSessions(app.instances, app.ownership);
    const restarted = new PromptLedger(
      restartedRpc,
      app.index,
      (cause) => app.errors.push(cause),
    );
    const restartSettled: AutomationSettlement[] = [];
    const restartDrain: string[] = [];
    restarted.bindAutomation({
      snapshot: () => app.facts,
      onAutomationSettled: (event) => restartSettled.push(event),
    });
    restarted.observeSettlement((id) => restartDrain.push(id));
    try {
      restarted.start(app.lane, "local");
      await until(() => app.row(second.messageID).state.phase === "withdrawn");
      assertEquals(app.row(second.messageID).state, {
        phase: "withdrawn",
        by: "native-cancel",
      });
      assertEquals(app.row(second.messageID).payloadRef, null);
      assertEquals(restarted.hasPending(sessionID), false);
      assert(restartDrain.includes(sessionID));
      assertEquals(
        app.policy.effect(
          "builtin",
          "example",
          sessionID,
          second.automation.occurrenceKey,
        )?.state,
        "withdrawn",
      );
      assertEquals(
        restartSettled.findLast(({ messageID }) =>
          messageID === second.messageID
        )?.state,
        "withdrawn",
      );
      assertEquals(app.errors, []);
    } finally {
      restarted.close();
    }
  } finally {
    unlistenFrames();
    unlistenSettled();
  }
});

test("2.461: explicit session.outbox.check retires accepted automation without exposing Recall", async () => {
  await using app = await composed(v2);
  let explicitReads = 0;
  app.native.capabilities.prompt!.checkSubmission = () => {
    explicitReads++;
    return Promise.resolve({ state: "absent" });
  };
  const target = pluginPrompt();
  assert(app.admit(target).ok);
  app.store.apply(app.row(target.messageID), {
    phase: "accepted",
    evidence: "native-inbox",
  }, { release: false });

  const [projected] = app.ledger.frame(sessionID).items;
  assertEquals(projected.checkable, true);
  assertEquals(projected.recallable, undefined);
  assertEquals(projected.resendable, undefined);
  assert(activeAutomationCompetitor(app.row(target.messageID).state));
  assertEquals(app.admit().ok, false);

  assertEquals(
    await app.rpc.dispatch("session.outbox.check", {
      sessionID,
      messageID: target.messageID,
    }),
    { state: "absent" },
  );
  assertEquals(explicitReads, 1);
  assertEquals(app.row(target.messageID).state, {
    phase: "withdrawn",
    by: "native-cancel",
  });
  assertEquals(app.row(target.messageID).payloadRef, null);
  assertEquals(app.ledger.hasPending(sessionID), false);
  assertEquals(
    activeAutomationCompetitor(app.row(target.messageID).state),
    false,
  );
  assertEquals(
    await app.rpc.dispatch("session.outbox.check", {
      sessionID,
      messageID: target.messageID,
    }),
    { state: "absent" },
  );
  assertEquals(explicitReads, 1);
  assert(app.admit().ok);
});

test("2.461: human Stop cancels accepted and post-POST unknown automation without user-draft reclassification", async () => {
  // 1. session.abort { recoverOutbox: true } cancels accepted automation natively.
  {
    await using app = await composed(v2);
    const withdrawn: string[] = [];
    const settledSessions: string[] = [];
    app.ledger.observeSettlement((id) => settledSessions.push(id));
    app.native.capabilities.prompt!.withdraw = (_sid, mid) => {
      withdrawn.push(mid);
      return Promise.resolve({ state: "withdrawn" });
    };
    registerPrompt(app.rpc, undefined, app.ledger);

    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.start();
    await until(() => app.row(input.messageID).state.phase === "accepted");
    assertEquals(app.ledger.frame(sessionID).items[0].recallable, undefined);

    await app.rpc.dispatch("session.abort", {
      sessionID,
      recoverOutbox: true,
    });
    assertEquals(withdrawn, [input.messageID]);
    assertEquals(app.row(input.messageID).state, {
      phase: "withdrawn",
      by: "native-cancel",
    });
    assertEquals(app.row(input.messageID).payloadRef, null);
    assertEquals(
      await app.rpc.dispatch("session.outbox.stopped", { sessionID }),
      [],
    );
    assertEquals(app.ledger.hasPending(sessionID), false);
    assert(settledSessions.includes(sessionID));
    assertEquals(
      app.policy.effect(
        "builtin",
        "example",
        sessionID,
        input.automation.occurrenceKey,
      )?.state,
      "withdrawn",
    );
    assertEquals(
      app.settled.findLast(({ messageID }) => messageID === input.messageID)
        ?.state,
      "withdrawn",
    );
    assert(app.admit().ok);
  }

  // 2. Promotion winning the Stop race transitions accepted automation to started.
  {
    await using app = await composed(v2);
    app.native.capabilities.prompt!.withdraw = () =>
      Promise.resolve({ state: "started" });
    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.store.apply(app.row(input.messageID), {
      phase: "accepted",
      evidence: "native-inbox",
    }, { release: false });

    await app.ledger.stopPending(sessionID);
    assertEquals(app.row(input.messageID).state, {
      phase: "started",
      evidence: "native-promotion",
    });
    assertEquals(
      await app.rpc.dispatch("session.outbox.stopped", { sessionID }),
      [],
    );
  }

  // 3. Post-POST in-flight unknown automation (already payload-free / out of live) is cancelled by Stop.
  {
    const postedStarted = Promise.withResolvers<void>();
    const finishPost = Promise.withResolvers<void>();
    const withdrawn: string[] = [];
    const app = await composed(v2, async (_input, operation) => {
      await operation.beforeEffect();
      await operation.beforePrompt?.();
      operation.progress({ phase: "running", code: "prompt-attempted" });
      postedStarted.resolve();
      await finishPost.promise;
      throw new Error("lost after POST");
    });
    await using _owned = app;
    app.native.capabilities.prompt!.withdraw = (_sid, mid) => {
      withdrawn.push(mid);
      return Promise.resolve({ state: "withdrawn" });
    };

    const input = pluginPrompt();
    assert(app.admit(input).ok);
    app.start();
    await postedStarted.promise;

    const stopping = app.ledger.stopPending(sessionID);
    finishPost.resolve();
    await stopping;

    assertEquals(withdrawn, [input.messageID]);
    assertEquals(app.row(input.messageID).state, {
      phase: "withdrawn",
      by: "native-cancel",
    });
    assertEquals(app.row(input.messageID).payloadRef, null);
    assertEquals(
      await app.rpc.dispatch("session.outbox.stopped", { sessionID }),
      [],
    );
    assertEquals(app.ledger.hasPending(sessionID), false);
    assertEquals(
      app.policy.effect(
        "builtin",
        "example",
        sessionID,
        input.automation.occurrenceKey,
      )?.state,
      "withdrawn",
    );
    assert(app.admit().ok);
  }

  // 4. Local automation retired via #stopLocal (sweepPendingAfterAbort) ends as withdrawn / expired, never stoppedBeforeStart.
  {
    await using app = await composed(v2);
    const localAuto = seed(app.store);
    await app.ledger.sweepPendingAfterAbort(sessionID);
    assertEquals(app.row(localAuto.messageID).state, {
      phase: "withdrawn",
      by: "expired",
    });
    assertEquals(app.row(localAuto.messageID).payloadRef, null);
    assertEquals(
      await app.rpc.dispatch("session.outbox.stopped", { sessionID }),
      [],
    );
  }
});
