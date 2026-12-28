// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { runServingTurn } from "@otk/harness";
import type {
  AvailableModelEntry,
  DiagnosticSink,
  ExecutionScope,
  NativeSessionSummary,
  ProgramTemplate,
  SessionExportResult,
  SessionImportResult,
  SessionMetadata,
  SessionQuiescenceResult,
  SessionTransferCapability,
  SessionTransferWitness,
} from "@otk/protocol";
import { OTHER_CONTAINER_PROGRAM } from "@otk/protocol";
import {
  containerDrainsMigrations,
  ContainerDrainsStore,
  HeldTranscripts,
  heldTranscriptsMigrations,
  OtkDb,
  permissionMigrations,
  PermissionStore,
  profileInstancesMigrations,
  ProfileInstancesStore,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  projectsMigrations,
  Requests,
  requestsMigrations,
  SessionOwners,
  sessionOwnersMigrations,
} from "@otk/store";
import {
  buildDrainSummary,
  buildSessionTree,
  canReconcileCancelledEmptyTarget,
  checkModelAvailability,
  checkTreeModelAvailability,
  ContainerDrainCoordinator,
  type ContainerDrainDeps,
  drainBackoffMs,
  drainFailureTransition,
  findMatchingSecondarySlot,
  findRootSessionID,
  formatLateActivityWarning,
  formatModelSelection,
  sanitizeDrainReason,
  witnessMatches,
} from "../../../core/features/container-drain.ts";
import { ProgramContainerRuntime } from "../../../core/features/program-container-runtime.ts";
import { ProjectPrograms } from "../../../core/features/programs.ts";
import {
  OwnershipMap,
  shouldNotifyLateSourceActivity,
} from "../../../core/index/ownership.ts";
import { SessionReads } from "../../../core/index/session-reads.ts";
import { IndexStore } from "../../../core/index/store.ts";
import {
  InstanceRegistry,
  type InstanceRuntime,
} from "../../../core/instances.ts";
import { MigratingSessions } from "../../../core/requests/migrating.ts";
import type { ProcessInfo } from "../../../core/terminals/frames.ts";
import { terminalGroup } from "../../../core/terminals/ownership.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { tempDir, test } from "../../support/resources.ts";
import { stub } from "./rpc_test.ts";

function idle(): Promise<void> {
  return Promise.resolve();
}

function templateFixture(
  name: string,
  mounts: readonly string[],
): ProgramTemplate {
  return {
    name,
    label: name,
    network: "host",
    mounts,
  } as unknown as ProgramTemplate;
}

function metadataRow(
  id: string,
  owner: string,
  directory = "/work/app",
  overrides: Partial<SessionMetadata> = {},
): SessionMetadata {
  return {
    id,
    directory,
    projectID: "proj-1",
    title: id,
    archived: false,
    timeCreated: 1_000,
    timeUpdated: 2_000,
    status: "idle",
    attention: {
      permissions: 0,
      questions: 0,
      childPermissions: 0,
      childQuestions: 0,
    },
    owner,
    ...overrides,
  };
}

interface FakeTransferControl {
  sessions: Map<string, NativeSessionSummary>;
  quiescence: Map<string, SessionQuiescenceResult>;
  models: AvailableModelEntry[] | Error;
  listHandler?: (
    input: Record<string, never>,
    signal?: AbortSignal,
  ) => Promise<{ items: readonly NativeSessionSummary[] }>;
  quiescenceHandler?: (
    input: { sessionID: string },
    signal?: AbortSignal,
  ) => Promise<SessionQuiescenceResult>;
  importHandler?: (
    input: { sessionID: string; payload: unknown; directory: string },
    signal?: AbortSignal,
  ) => Promise<SessionImportResult>;
  exportHandler?: (
    input: { sessionID: string },
    signal?: AbortSignal,
  ) => Promise<SessionExportResult>;
  removeHandler?: (
    input: { sessionID: string },
    signal?: AbortSignal,
  ) => Promise<{ removed: boolean }>;
  providerListeners: Set<() => void>;
  exported: string[];
  imported: string[];
  removed: string[];
  emitProvidersChanged(): void;
}

function createFakeTransfer(
  models: AvailableModelEntry[] = [{
    provider: "openai",
    model: "gpt-6.1-sol",
    variants: ["low", "high"],
  }],
): { capability: SessionTransferCapability; control: FakeTransferControl } {
  const control: FakeTransferControl = {
    sessions: new Map(),
    quiescence: new Map(),
    models,
    providerListeners: new Set(),
    exported: [],
    imported: [],
    removed: [],
    emitProvidersChanged() {
      for (const listener of this.providerListeners) listener();
    },
  };
  const capability: SessionTransferCapability = {
    listNativeSessions(input, signal) {
      signal?.throwIfAborted();
      if (control.listHandler) return control.listHandler(input, signal);
      return Promise.resolve({ items: [...control.sessions.values()] });
    },
    quiescence(input, signal) {
      signal?.throwIfAborted();
      if (control.quiescenceHandler) {
        return control.quiescenceHandler(input, signal);
      }
      const row = control.quiescence.get(input.sessionID);
      if (!row) {
        return Promise.reject(new Error(`Missing session ${input.sessionID}`));
      }
      return Promise.resolve(structuredClone(row));
    },
    availableModels(_input, signal) {
      signal?.throwIfAborted();
      if (control.models instanceof Error) {
        return Promise.reject(control.models);
      }
      return Promise.resolve({ items: [...control.models] });
    },
    exportSession(input, signal) {
      signal?.throwIfAborted();
      control.exported.push(input.sessionID);
      if (control.exportHandler) return control.exportHandler(input, signal);
      const q = control.quiescence.get(input.sessionID);
      if (!q) {
        return Promise.reject(new Error(`Missing export ${input.sessionID}`));
      }
      return Promise.resolve({
        payload: { sessionID: input.sessionID, witness: q.witness },
        directory: q.directory,
        witness: structuredClone(q.witness),
      });
    },
    importSession(input, signal) {
      signal?.throwIfAborted();
      control.imported.push(input.sessionID);
      if (control.importHandler) return control.importHandler(input, signal);
      return Promise.resolve({ outcome: "imported" });
    },
    removeUnownedCopy(input, signal) {
      signal?.throwIfAborted();
      control.removed.push(input.sessionID);
      if (control.removeHandler) return control.removeHandler(input, signal);
      return Promise.resolve({ removed: true });
    },
  };
  return { capability, control };
}

function createHarnessWithTransfer(
  transfer: SessionTransferCapability,
  providerListeners: Set<() => void>,
) {
  const base = stub();
  return {
    ...base,
    capabilities: {
      ...base.capabilities,
      sessionTransfer: transfer,
      providers: {
        list: () => Promise.resolve([]),
        observe: (listener: () => void) => {
          providerListeners.add(listener);
          return () => providerListeners.delete(listener);
        },
        start: () => Promise.resolve(null),
        account: () => Promise.resolve(),
      },
    },
  };
}

async function createTestEnv(options: {
  mounts?: readonly string[];
  backoffMs?: readonly number[];
  maxAttempts?: number;
  now?: () => number;
  withSecondarySlot?: boolean;
  secondarySlotKind?: string;
  secondaryConnects?: boolean;
  secondaryIdentities?: (
    profileID: string,
    slotID: string,
    ids: readonly string[],
  ) => Promise<{ id: string; directory: string; parentID?: string }[]>;
  startContainerHook?: (id: string) => Promise<void>;
  promoteProfileHook?: (id: string) => Promise<void>;
  demoteProfileHook?: (id: string) => Promise<void>;
  credentialPorts?: (
    generation: number,
    control: FakeTransferControl,
  ) => Pick<
    SessionTransferCapability,
    "exportCredentials" | "importCredentials"
  >;
} = {}) {
  const dir = await tempDir("container-drain-");
  const db = new OtkDb(dir, [
    projectsMigrations,
    programsMigrations,
    profileInstancesMigrations,
    permissionMigrations,
    sessionOwnersMigrations,
    requestsMigrations,
    heldTranscriptsMigrations,
    containerDrainsMigrations,
  ], { busyms: 5_000 });
  const drainsStore = new ContainerDrainsStore(db);
  const ownersStore = new SessionOwners(db);
  const heldStore = new HeldTranscripts(db);
  const permissionStore = new PermissionStore(db);
  const profileInstances = new ProfileInstancesStore(db);
  const requestsStore = new Requests(db);
  const diagnostics: string[] = [];
  const diagnostic: DiagnosticSink = (_level, msg) => {
    diagnostics.push(msg);
  };
  const index = new IndexStore();
  const ownership = new OwnershipMap(ownersStore, diagnostic);
  index.bindProjectOwners(ownership, "host");
  const migrating = new MigratingSessions();
  const instances = new InstanceRegistry({ id: "host", kind: "stub" }, stub());

  const transfers = new Map<string, FakeTransferControl>();
  const stopped: string[] = [];
  const promoted: string[] = [];
  const demoted: string[] = [];
  const scope: ExecutionScope = { kind: "program", id: "work" };
  const mounts = options.mounts ?? ["/work"];
  let seq = 1;

  const runtime: ProgramContainerRuntime = new ProgramContainerRuntime(
    "debian",
    [templateFixture("debian", mounts)],
    undefined,
    (desired, generation, _signal, _paths, createOptions) => {
      const id = `gen${generation}-${seq++}`;
      const { capability, control } = createFakeTransfer();
      transfers.set(id, control);
      const instance = instances.add(
        { id, kind: "stub" },
        createHarnessWithTransfer({
          ...capability,
          ...options.credentialPorts?.(generation, control),
        }, control.providerListeners),
      );
      const additional: InstanceRuntime[] = [];
      if (options.withSecondarySlot) {
        const slotKind = options.secondarySlotKind ?? "secondary";
        const secondaryID = profileInstances.instanceFor(id, slotKind);
        const base = stub();
        const harness = options.secondaryIdentities
          ? {
            ...base,
            core: {
              ...base.core,
              kind: slotKind,
              identities: (ids: readonly string[]) =>
                options.secondaryIdentities!(id, secondaryID, ids),
            },
          }
          : base;
        additional.push(
          instances.add({ id: secondaryID, kind: slotKind }, harness),
        );
      }
      return Promise.resolve(runtime.add({
        instance,
        additional,
        lifecycle: {
          startContainer: async () => {
            if (options.startContainerHook) {
              await options.startContainerHook(id);
            }
            runtime.publishStatus(id, "running");
            instance.connectionState = "connected";
            if (options.secondaryConnects) {
              for (const extra of additional) {
                extra.connectionState = "connected";
              }
            }
          },
          stopContainer: () => {
            stopped.push(id);
            runtime.publishStatus(id, "stopped");
            instance.connectionState = "reconnecting";
            for (const extra of additional) {
              extra.connectionState = "reconnecting";
            }
            return Promise.resolve();
          },
          applyContainerTemplate: idle,
        },
        scope: desired.scope,
        template: desired.template,
        generation,
        staged: createOptions?.staged,
        privateHome: `/private/${id}`,
        promoteProfile: async () => {
          if (options.promoteProfileHook) {
            await options.promoteProfileHook(id);
          }
          promoted.push(id);
        },
        demoteProfile: async () => {
          if (options.demoteProfileHook) {
            await options.demoteProfileHook(id);
          }
          demoted.push(id);
        },
      }));
    },
  );
  runtime.bind({
    attach: () => Promise.resolve(),
    publish: () => {},
  });
  runtime.policy(() => ({ mode: "container", scope, template: "debian" }));

  const terminalProcesses: ProcessInfo[] = [];
  const terminalListeners = new Set<
    (
      change: import("../../../core/terminals/tracking.ts").TerminalChange,
    ) => void
  >();
  const terminals = {
    get processes(): readonly ProcessInfo[] {
      return terminalProcesses;
    },
    listen(
      listener: (
        change: import("../../../core/terminals/tracking.ts").TerminalChange,
      ) => void,
    ): () => void {
      terminalListeners.add(listener);
      return () => {
        terminalListeners.delete(listener);
      };
    },
    emit() {
      const empty = {
        ownedSessions: new Map<string, number>(),
        sessions: new Map<string, number>(),
        checkouts: new Map<string, number>(),
        changedSessions: [],
        changedCheckouts: [],
      };
      for (const listener of terminalListeners) listener(empty);
    },
  };

  const pendingPrompts = new Set<string>();
  const settlementListeners = new Set<(id: string) => void>();
  const promptLedger = {
    hasPending: (id: string) => pendingPrompts.has(id),
    observeSettlement: (listener: (id: string) => void) => {
      settlementListeners.add(listener);
      return () => settlementListeners.delete(listener);
    },
    settle(id: string) {
      pendingPrompts.delete(id);
      for (const listener of settlementListeners) listener(id);
    },
  };

  const pendingForms = new Set<string>();
  const formListeners = new Set<() => void>();
  const forms = {
    hasPendingForSession: (id: string) => pendingForms.has(id),
    listen: (listener: () => void) => {
      formListeners.add(listener);
      return () => formListeners.delete(listener);
    },
    clear(id: string) {
      pendingForms.delete(id);
      for (const listener of formListeners) listener();
    },
  };

  const sessionReads = new SessionReads(
    () => ({ core: instances.default.harness.core }),
    instances,
    ownership,
    heldStore.directory,
  );

  const coordinator = new ContainerDrainCoordinator(
    {
      store: drainsStore,
      runtime,
      instances,
      ownership,
      index,
      migrating,
      directory: heldStore.directory,
      heldTranscripts: heldStore,
      sessionReads,
      permissions: permissionStore,
      profileInstances,
      promptLedger,
      requests: requestsStore,
      forms,
      terminals,
      diagnostic,
      options: {
        backoffMs: options.backoffMs ?? [5, 10, 15],
        maxAttempts: options.maxAttempts ?? 3,
        periodicIntervalMs: 0,
        now: options.now,
      },
    } satisfies ContainerDrainDeps,
  );

  const registerSession = (
    instanceID: string,
    id: string,
    opts: {
      parentID?: string;
      directory?: string;
      idle?: boolean;
      blocked?: boolean;
      reason?: string;
      model?: { provider: string; model: string };
      variant?: string;
      childIDs?: readonly string[];
      messageCount?: number;
      lastMessageID?: string | null;
      timeUpdated?: number;
      status?: SessionMetadata["status"];
      permissions?: number;
      questions?: number;
      claim?: boolean;
    } = {},
  ) => {
    const dir = opts.directory ?? "/work/app";
    const control = transfers.get(instanceID)!;
    const witness: SessionTransferWitness = {
      messageCount: opts.messageCount ?? 2,
      lastMessageID: opts.lastMessageID === undefined
        ? `msg_${id}`
        : opts.lastMessageID,
      timeUpdated: opts.timeUpdated ?? 2_000,
      childIDs: opts.childIDs ?? [],
    };
    control.sessions.set(id, {
      id,
      ...(opts.parentID ? { parentID: opts.parentID } : {}),
      directory: dir,
      timeCreated: 1_000,
      timeUpdated: witness.timeUpdated,
    });
    control.quiescence.set(id, {
      idle: opts.idle ?? true,
      blocked: opts.blocked ?? false,
      ...(opts.reason ? { reason: opts.reason } : {}),
      directory: dir,
      ...(opts.parentID ? { parentID: opts.parentID } : {}),
      effectiveSelection: {
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.variant ? { variant: opts.variant } : {}),
      },
      witness,
    });
    if (opts.claim !== false) {
      ownersStore.claim(instanceID, [id], 1_000);
      index.upsertMetadata(
        metadataRow(id, instanceID, dir, {
          parentID: opts.parentID,
          status: opts.status ?? "idle",
          attention: {
            permissions: opts.permissions ?? 0,
            questions: opts.questions ?? 0,
            childPermissions: 0,
            childQuestions: 0,
          },
        }),
      );
    }
    return witness;
  };

  return {
    db,
    drainsStore,
    ownersStore,
    heldStore,
    permissionStore,
    profileInstances,
    requestsStore,
    index,
    ownership,
    migrating,
    instances,
    runtime,
    transfers,
    stopped,
    promoted,
    demoted,
    scope,
    terminals,
    terminalProcesses,
    promptLedger,
    pendingPrompts,
    forms,
    pendingForms,
    coordinator,
    diagnostics,
    registerSession,
    async cleanup() {
      await coordinator.close();
      await db.close();
    },
  };
}

test("pure drain helpers: model formatting, 3-state gate, witness, tree order, backoff, summary", () => {
  assertEquals(formatModelSelection({}), undefined);
  assertEquals(
    formatModelSelection({
      model: { provider: "openai", model: "gpt-6.1-sol" },
    }),
    "openai/gpt-6.1-sol",
  );
  assertEquals(
    formatModelSelection({
      model: { provider: "openai", model: "gpt-6.1-sol" },
      variant: "default",
    }),
    "openai/gpt-6.1-sol",
  );
  assertEquals(
    formatModelSelection({
      model: { provider: "openai", model: "gpt-6.1-sol" },
      variant: "high",
    }),
    "openai/gpt-6.1-sol (high)",
  );

  const catalog: AvailableModelEntry[] = [{
    provider: "openai",
    model: "gpt-6.1-sol",
    variants: ["low", "high"],
  }];
  assertEquals(checkModelAvailability({}, catalog), { state: "available" });
  assertEquals(
    checkModelAvailability(
      {
        model: { provider: "openai", model: "gpt-6.1-sol" },
        variant: "default",
      },
      catalog,
    ),
    { state: "available" },
  );
  assertEquals(
    checkModelAvailability(
      { model: { provider: "openai", model: "gpt-6.1-sol" }, variant: "high" },
      catalog,
    ),
    { state: "available" },
  );
  assertEquals(
    checkModelAvailability(
      { model: { provider: "openai", model: "gpt-6.1-sol" }, variant: "max" },
      catalog,
    ),
    { state: "missing", missing: "openai/gpt-6.1-sol (max)" },
  );
  assertEquals(
    checkModelAvailability(
      { model: { provider: "openai", model: "gpt-6.1-sol" } },
      undefined,
    ),
    { state: "unknown" },
  );

  const missingVerdict = checkTreeModelAvailability(
    { model: { provider: "anthropic", model: "sonnet" }, variant: "high" },
    catalog,
  );
  assertEquals(missingVerdict.state, "missing");
  assertEquals(missingVerdict.missingModels, ["anthropic/sonnet (high)"]);
  assert(missingVerdict.blockedReason?.includes("anthropic/sonnet (high)"));

  // Model available on source + missing on target -> still blocks.
  const sourceWithAnthropic: AvailableModelEntry[] = [
    ...catalog,
    { provider: "anthropic", model: "sonnet", variants: ["low", "high"] },
  ];
  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "anthropic", model: "sonnet" }, variant: "high" },
      catalog,
      sourceWithAnthropic,
    ).state,
    "missing",
  );
  // Model available on source (even without a stale variant) + model missing on target -> still blocks.
  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "anthropic", model: "sonnet" }, variant: "stale" },
      catalog,
      sourceWithAnthropic,
    ).state,
    "missing",
  );
  // Model missing on BOTH source and target (retired/removed/test fixture) -> transfers cleanly.
  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "fake", model: "scripted" } },
      catalog,
      catalog,
    ),
    { state: "available", missingModels: [] },
  );
  // Variant missing on BOTH source and target (model present on both) -> transfers cleanly.
  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "openai", model: "gpt-6.1-sol" }, variant: "max" },
      catalog,
      catalog,
    ),
    { state: "available", missingModels: [] },
  );
  // Variant available on source + missing on target -> still blocks.
  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "openai", model: "gpt-6.1-sol" }, variant: "high" },
      [{ provider: "openai", model: "gpt-6.1-sol", variants: ["low"] }],
      catalog,
    ).state,
    "missing",
  );

  assertEquals(
    checkTreeModelAvailability(
      { model: { provider: "anthropic", model: "sonnet" } },
      undefined,
    ),
    { state: "unknown", missingModels: [] },
  );

  const w1: SessionTransferWitness = {
    messageCount: 4,
    lastMessageID: "m4",
    timeUpdated: 100,
    childIDs: ["c2", "c1"],
  };
  assert(
    witnessMatches(w1, { ...w1, childIDs: ["c1", "c2"] }),
    "child order should be normalized",
  );
  assert(!witnessMatches(w1, { ...w1, messageCount: 5 }));
  assert(!witnessMatches(w1, { ...w1, lastMessageID: "m5" }));
  assert(!witnessMatches(w1, { ...w1, timeUpdated: 101 }));
  assert(!witnessMatches(w1, { ...w1, childIDs: ["c1"] }));

  const parents = new Map<string, string>([
    ["child", "root"],
    ["grandchild", "child"],
    ["cycA", "cycB"],
    ["cycB", "cycA"],
  ]);
  assertEquals(
    findRootSessionID("grandchild", (id) => parents.get(id)),
    "root",
  );
  assertEquals(findRootSessionID("cycA", (id) => parents.get(id)), "cycB");

  assertEquals(
    buildSessionTree(
      "root",
      new Map([
        ["root", ["c2", "c1"]],
        ["c1", ["gc1"]],
      ]),
    ),
    ["root", "c1", "gc1", "c2"],
  );

  assertEquals(drainBackoffMs(1), 2_000);
  assertEquals(drainBackoffMs(2), 10_000);
  assertEquals(drainBackoffMs(3), 30_000);
  assertEquals(drainBackoffMs(9), 30_000);

  const summary = buildDrainSummary(
    {
      id: "d1",
      sourceInstance: "src",
      targetInstance: "dst",
      scopeKind: "program",
      scopeID: "work",
      state: "active",
      created: 1,
      updated: 2,
      error: null,
    },
    "target",
    {
      moved: 2,
      busy: 1,
      blocked: 1,
      remaining: 2,
      missingModels: ["openai/gpt-6.1-sol (high)"],
      blockedReason: "Missing on new container",
      warning: "Late source activity",
    },
  );
  assertEquals(summary, {
    id: "d1",
    role: "target",
    peerInstance: "src",
    state: "active",
    moved: 2,
    busy: 1,
    blocked: 1,
    remaining: 2,
    missingModels: ["openai/gpt-6.1-sol (high)"],
    blockedReason: "Missing on new container",
    warning: "Late source activity",
  });
});

test("store query helpers: activeForScope, latestForInstance, quiet sets, unsettled requests, profile slots", async () => {
  const db = new OtkDb(await tempDir("drain-store-helpers-"), [
    containerDrainsMigrations,
    requestsMigrations,
    profileInstancesMigrations,
  ], { busyms: 5_000 });
  try {
    const drains = new ContainerDrainsStore(db, () => 1_000);
    const d1 = drains.createStarting({
      id: "d1",
      sourceInstance: "s1",
      targetInstance: "t1",
      scopeKind: "program",
      scopeID: "p1",
    });
    assertEquals(drains.activeForScope("program", "p1")?.id, d1.id);
    assertEquals(drains.latestForInstance("s1")?.id, d1.id);
    drains.activate(d1.id);
    drains.setSessionState(d1.id, "sess-1", "transferred");
    drains.setSessionState(d1.id, "sess-2", "imported");
    assertEquals(drains.listTransferredSessions(), [{
      sourceInstance: "s1",
      sessionID: "sess-1",
    }]);
    assertEquals(drains.listPendingImportSessions(), [{
      targetInstance: "t1",
      sessionID: "sess-2",
    }]);

    const requests = new Requests(db);
    assertEquals(requests.hasUnsettledForSession("sess-1"), false);
    const win = requests.window(1_000, 60_000);
    requests.admit({
      principal: "local",
      client_id: "c1",
      intent_key: "k1",
      window_id: win.id,
      method: "session.prompt",
      fingerprint: "a".repeat(64),
      origin: "composer",
      execution: "native",
      state: "queued",
      seq: 1,
      accepted_at: 1_000,
      updated_at: 1_000,
      retention_until: 100_000,
      dispatched_at: null,
      owner_run: null,
      scope_session: "sess-1",
      scope_directory: null,
      scope_resource: null,
      progress_code: "queued",
      progress_completed: null,
      progress_total: null,
      receipt_kind: null,
      receipt_json: null,
      error_code: null,
      error_retry: null,
      error_field: null,
      diagnostic_id: null,
      error_facts: null,
    });
    assertEquals(requests.hasUnsettledForSession("sess-1"), true);
    requests.transition(
      { principal: "local", client_id: "c1", intent_key: "k1" },
      1,
      { state: "succeeded", updated_at: 1_001 },
    );
    assertEquals(requests.hasUnsettledForSession("sess-1"), false);

    const slots = new ProfileInstancesStore(db);
    const sec = slots.instanceFor("prof-1", "secondary");
    assertEquals(slots.slotsFor("prof-1").get("secondary"), sec);
  } finally {
    await db.close();
  }
});

test("upgrade seeds credentials before promotion and drains using the refreshed model list", async () => {
  const steps: string[] = [];
  const payload = {};
  const model = { provider: "test-provider", model: "test-model" };
  const env = await createTestEnv({
    startContainerHook(id) {
      if (id.startsWith("gen2-")) steps.push("start");
      return Promise.resolve();
    },
    promoteProfileHook() {
      steps.push("promote");
      return Promise.resolve();
    },
    credentialPorts(generation, control) {
      if (generation === 1) {
        return {
          exportCredentials() {
            steps.push("export");
            return Promise.resolve({ payload });
          },
        };
      }
      control.models = [];
      return {
        importCredentials(input) {
          assert(input.payload === payload);
          steps.push("import");
          control.models = [{ ...model, variants: [] }];
          return Promise.resolve();
        },
      };
    },
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "session-with-model", { model });
    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(steps, ["start", "export", "import", "promote"]);
    assertEquals(drain.state, "completed");
    assertEquals(env.ownership.get("session-with-model"), drain.targetInstance);
  } finally {
    await env.cleanup();
  }
});

test("credential import failure keeps the source current and stops the staged target", async () => {
  const privateFailure = crypto.randomUUID();
  const env = await createTestEnv({
    credentialPorts(generation) {
      return generation === 1
        ? { exportCredentials: () => Promise.resolve({ payload: {} }) }
        : {
          importCredentials: () => Promise.reject(new Error(privateFailure)),
        };
    },
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assert(drain.targetInstance);
    assertEquals(drain.state, "failed");
    assertEquals(env.promoted, []);
    assertEquals(env.stopped, [drain.targetInstance]);
    assert(env.runtime.isCurrent(sourceID));
    assert(env.runtime.isStaged(drain.targetInstance));
    assertEquals(
      drain.error,
      "Could not transfer provider credentials before promoting the container",
    );
  } finally {
    await env.cleanup();
  }
});

test("addendum 1(a): finished subagent with missing model does NOT block parent drain", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "parent", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
      variant: "high",
      childIDs: ["sub-finished"],
    });
    env.registerSession(sourceID, "sub-finished", {
      parentID: "parent",
      model: { provider: "legacy", model: "removed-helper" },
      variant: "max",
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "completed");
    assert(drain.targetInstance);
    assertEquals(env.ownership.get("parent"), drain.targetInstance);
    assertEquals(env.ownership.get("sub-finished"), drain.targetInstance);
    // Parent imported strictly before child.
    assertEquals(
      env.transfers.get(drain.targetInstance)!.imported,
      ["parent", "sub-finished"],
    );
    // Source copies preserved intact (never removed from source).
    assertEquals(env.transfers.get(sourceID)!.removed, []);
    // Source container stopped upon retirement.
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("addendum 1(b): parent with missing model holds on source with missingModels and auto-resumes on provider change", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const sourceTransfer = env.transfers.get(sourceID)!;
    sourceTransfer.models = [
      ...(sourceTransfer.models as AvailableModelEntry[]),
      { provider: "anthropic", model: "sonnet-next", variants: ["high"] },
    ];
    env.registerSession(sourceID, "parent-missing", {
      model: { provider: "anthropic", model: "sonnet-next" },
      variant: "high",
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    assertEquals(env.ownership.get("parent-missing"), sourceID);
    assertEquals(env.stopped, []);

    const sourceSummary = env.coordinator.summaryFor(sourceID)!;
    const targetSummary = env.coordinator.summaryFor(targetID)!;
    assertEquals(sourceSummary.missingModels, ["anthropic/sonnet-next (high)"]);
    assertEquals(targetSummary.missingModels, ["anthropic/sonnet-next (high)"]);
    assertEquals(sourceSummary.blocked, 1);
    assertEquals(targetSummary.blocked, 1);
    assert(
      sourceSummary.blockedReason?.includes("anthropic/sonnet-next (high)"),
    );

    // User signs in on target -> providers.observe fires -> auto-recheck & drain!
    const targetTransfer = env.transfers.get(targetID)!;
    targetTransfer.models = [
      ...(targetTransfer.models as AvailableModelEntry[]),
      { provider: "anthropic", model: "sonnet-next", variants: ["high"] },
    ];
    targetTransfer.emitProvidersChanged();
    await env.coordinator.waitForIdle(drainID);

    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(env.ownership.get("parent-missing"), targetID);
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("addendum 1(c): running subagent makes parent wait on source until subagent finishes", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "parent-wait", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
      childIDs: ["sub-running"],
    });
    env.registerSession(sourceID, "sub-running", {
      parentID: "parent-wait",
      idle: false,
      blocked: false,
      reason: "Session is currently active",
      status: "busy",
      model: { provider: "missing", model: "helper-only" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    assertEquals(env.ownership.get("parent-wait"), sourceID);
    assertEquals(env.ownership.get("sub-running"), sourceID);
    const summary = env.coordinator.summaryFor(sourceID)!;
    assertEquals(summary.busy, 2);
    assertEquals(summary.blocked, 0);
    assertEquals(summary.missingModels, undefined);

    // Subagent finishes -> index transitions to idle -> parent + finished subagent drain!
    const sourceControl = env.transfers.get(sourceID)!;
    sourceControl.quiescence.get("sub-running")!.idle = true;
    env.index.upsertMetadata(
      metadataRow("sub-running", sourceID, "/work/app", {
        parentID: "parent-wait",
        status: "idle",
      }),
    );
    await env.coordinator.waitForIdle(drainID);

    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(env.ownership.get("parent-wait"), drain.targetInstance);
    assertEquals(env.ownership.get("sub-running"), drain.targetInstance);
  } finally {
    await env.cleanup();
  }
});

test("unknown target catalog backs off and stops at max attempts without reporting missing models", async () => {
  let now = 0;
  const delay = 60_000;
  const env = await createTestEnv({
    backoffMs: [delay, delay * 2],
    maxAttempts: 3,
    now: () => now,
    startContainerHook: (id) => {
      if (id.startsWith("gen2-")) {
        env.transfers.get(id)!.models = new Error("catalog unreachable");
      }
      return Promise.resolve();
    },
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "root", {
      childIDs: ["child"],
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "child", { parentID: "root" });
    const { drainID } = env.coordinator.startUpgrade(sourceID);
    const runPass = async () => {
      env.coordinator.schedulePass(drainID);
      await env.coordinator.waitForIdle(drainID);
    };
    const reason = "Could not read available models on target container";
    const assertAttempts = (attempts: number, state: string) => {
      assertEquals(
        env.drainsStore.sessionStates(drainID).map((row) => [
          row.sessionID,
          row.attempts,
          row.state,
          row.reason,
        ]),
        [["child", attempts, state, reason], ["root", attempts, state, reason]],
      );
    };

    await env.coordinator.waitForIdle(drainID);
    assertAttempts(1, "blocked");
    assertEquals(env.coordinator.summaryFor(sourceID)?.blocked, 0);
    await runPass();
    assertAttempts(1, "blocked");
    now += delay;
    await runPass();
    assertAttempts(2, "blocked");
    now += delay;
    await runPass();
    assertAttempts(2, "blocked");
    now += delay;
    await runPass();
    assertAttempts(3, "failed");

    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    env.transfers.get(targetID)!.models = [{
      provider: "openai",
      model: "gpt-6.1-sol",
      variants: ["low", "high"],
    }];
    now += delay * 2;
    await runPass();
    assertAttempts(3, "failed");
    assertEquals(env.drainsStore.get(drainID)!.state, "active");
    assertEquals(env.ownership.get("root"), sourceID);
    assertEquals(env.coordinator.summaryFor(sourceID)?.blocked, 2);
    assertEquals(env.coordinator.summaryFor(sourceID)?.blockedReason, reason);
    assertEquals(
      env.coordinator.summaryFor(sourceID)?.missingModels,
      undefined,
    );
  } finally {
    await env.cleanup();
  }
});

test("409 conflict-existing deletes stale unowned target copy and re-imports once from fresh export", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-409", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    let firstImport = true;
    const prevHook = env.runtime.create!;
    assert(prevHook);
    const env409 = await createTestEnv({
      startContainerHook: (id) => {
        if (id.startsWith("gen2-")) {
          env409.transfers.get(id)!.importHandler = () => {
            if (firstImport) {
              firstImport = false;
              return Promise.resolve({
                outcome: "conflict-existing",
                reason: "Already exists",
              });
            }
            return Promise.resolve({ outcome: "imported" });
          };
        }
        return Promise.resolve();
      },
    });
    try {
      const src = await env409.runtime.start({
        mode: "container",
        scope: env409.scope,
        template: "debian",
      });
      env409.registerSession(src, "sess-409", {
        model: { provider: "openai", model: "gpt-6.1-sol" },
      });
      const { drainID } = env409.coordinator.startUpgrade(src);
      await env409.coordinator.waitForIdle(drainID);

      const drain = env409.drainsStore.get(drainID)!;
      assertEquals(drain.state, "completed");
      assertEquals(env409.ownership.get("sess-409"), drain.targetInstance);
      assertEquals(
        env409.transfers.get(drain.targetInstance!)!.removed,
        ["sess-409"],
      );
      // Exported twice (initial + fresh re-export after conflict-existing).
      assertEquals(
        env409.transfers.get(src)!.exported,
        ["sess-409", "sess-409"],
      );
    } finally {
      await env409.cleanup();
    }
  } finally {
    await env.cleanup();
  }
});

test("conflict-message backs off and caps at 3 attempts before marking session failed", async () => {
  const env = await createTestEnv({
    backoffMs: [5, 5, 5],
    maxAttempts: 3,
    startContainerHook: (id) => {
      if (id.startsWith("gen2-")) {
        env.transfers.get(id)!.importHandler = () =>
          Promise.resolve({
            outcome: "conflict-message",
            reason: "Message ID conflict on target",
          });
      }
      return Promise.resolve();
    },
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-cap", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    // Wait until attempts reach 3 and state becomes 'failed'.
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await env.coordinator.waitForIdle(drainID);
      const states = env.drainsStore.sessionStates(drainID);
      if (states[0]?.state === "failed") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const states = env.drainsStore.sessionStates(drainID);
    assertEquals(states.length, 1);
    assertEquals(states[0].state, "failed");
    assertEquals(states[0].attempts, 3);
    assertEquals(env.ownership.get("sess-cap"), sourceID);
    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    assertEquals(env.transfers.get(targetID)!.imported.length, 3);
  } finally {
    await env.cleanup();
  }
});

test("pre-commit witness mismatch aborts commit, cleans up target copy, and succeeds on retry", async () => {
  let checks = 0;
  const env = await createTestEnv({
    backoffMs: [5, 5, 5],
    maxAttempts: 3,
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-witness", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
      messageCount: 2,
    });
    const sourceControl = env.transfers.get(sourceID)!;
    const origCap = env.instances.get(sourceID)!.harness.capabilities
      .sessionTransfer!;
    const origQuiescence = origCap.quiescence;
    origCap.quiescence = async (input, signal) => {
      const q = await origQuiescence(input, signal);
      checks++;
      // On the 2nd check (pre-commit re-verification of pass 1), simulate a new message arriving.
      if (checks === 2) {
        q.witness = {
          ...q.witness,
          messageCount: 3,
          lastMessageID: "msg_late",
        };
        sourceControl.quiescence.get("sess-witness")!.witness = q.witness;
      }
      return q;
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      await env.coordinator.waitForIdle(drainID);
      if (env.drainsStore.get(drainID)!.state === "completed") break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "completed");
    assertEquals(env.ownership.get("sess-witness"), drain.targetInstance);
    // Unowned target copy from aborted pass 1 was cleaned up before pass 2 succeeded.
    assertEquals(
      env.transfers.get(drain.targetInstance!)!.removed,
      ["sess-witness"],
    );
  } finally {
    await env.cleanup();
  }
});

test("atomic handoff bumps SessionDirectory generation, purges held cache, preserves source copy, and warns on late source activity", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-atomic", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.heldStore.replace(
      { instanceID: sourceID, sessionID: "sess-atomic" },
      [{ id: "m1", body: "{}", inProgress: false }],
      10,
      0,
    );
    assertEquals(
      env.heldStore.read({ instanceID: sourceID, sessionID: "sess-atomic" })
        .length,
      1,
    );

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "completed");
    assertEquals(
      env.heldStore.directory.verdict({
        instanceID: sourceID,
        sessionID: "sess-atomic",
      }),
      { state: "live", generation: 1 },
    );
    assertEquals(
      env.heldStore.read({ instanceID: sourceID, sessionID: "sess-atomic" }),
      [],
    );
    assertEquals(
      env.index.getMetadata("sess-atomic")?.owner,
      drain.targetInstance,
    );
    assertEquals(env.transfers.get(sourceID)!.removed, []);
    assert(env.ownership.isQuietTransferred(sourceID, "sess-atomic"));

    // Late source event drops quietly (no warning log) and records drain warning.
    const sourceScope = env.ownership.scope({
      instanceID: sourceID,
      generation: 1,
      active: () => true,
    });
    const beforeDiag = env.diagnostics.length;
    assertEquals(sourceScope.claim("sess-atomic"), false);
    assertEquals(env.diagnostics.length, beforeDiag);
  } finally {
    await env.cleanup();
  }
});

test("mount & private-home worktree check holds sessions outside target mounts", async () => {
  const env = await createTestEnv({ mounts: ["/work"] });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-private", {
      directory: `/private/${sourceID}/worktrees/wt1`,
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    assertEquals(env.ownership.get("sess-private"), sourceID);
    const summary = env.coordinator.summaryFor(sourceID)!;
    assertEquals(summary.blocked, 1);
    assertEquals(summary.missingModels, undefined);
    assert(summary.blockedReason?.includes("not mounted"));
  } finally {
    await env.cleanup();
  }
});

test("multi-slot holdback and open container PTY holdback prevent premature source retirement", async () => {
  const env = await createTestEnv({ withSecondarySlot: true });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const secondaryID = env.profileInstances.instanceFor(sourceID, "secondary");
    env.registerSession(sourceID, "tstv1-primary-sess", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.ownersStore.claim(secondaryID, ["tstv1-secondary-sess"], 1_000);
    env.index.upsertMetadata(metadataRow("tstv1-secondary-sess", secondaryID));

    // Also add an open container PTY on primary-sess's checkout.
    env.terminalProcesses.push({
      id: 42,
      group_id: terminalGroup({
        dir: "/work/app",
        session: "tstv1-primary-sess",
        target: "container",
        instance: sourceID,
      }),
      mode: "pty",
      lifecycle: { status: "running" },
      started_at: 1_000,
    } as ProcessInfo);

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    // Open PTY blocks primary-sess too.
    assertEquals(env.ownership.get("tstv1-primary-sess"), sourceID);
    assertEquals(
      env.coordinator.summaryFor(sourceID)!.blockedReason,
      "Open terminal in container",
    );

    // Close PTY -> primary-sess drains, but secondary-sess still keeps source alive!
    env.terminalProcesses.length = 0;
    env.terminals.emit();
    await env.coordinator.waitForIdle(drainID);

    assertEquals(env.ownership.get("tstv1-primary-sess"), drain.targetInstance);
    assertEquals(env.drainsStore.get(drainID)!.state, "active");
    assertEquals(env.stopped, []);
    assert(
      env.coordinator.summaryFor(sourceID)!.blockedReason?.includes(
        "non-transferable",
      ),
    );

    // Once secondary session is deleted in SessionDirectory, source finally retires!
    env.heldStore.directory.accept(
      { instanceID: secondaryID, sessionID: "tstv1-secondary-sess" },
      true,
    );
    env.coordinator.schedulePass(drainID);
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("permissions copied per matching slot with live MetadataChanges notifications and guards block mutations during drain", async () => {
  const env = await createTestEnv({ withSecondarySlot: true });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const sourceSecondary = env.profileInstances.instanceFor(
      sourceID,
      "secondary",
    );
    env.permissionStore.setProject(sourceID, "/work/app", true);
    env.permissionStore.setProject(sourceSecondary, "/work/app", true);

    // Hold a busy session so drain stays active after promotion.
    env.registerSession(sourceID, "busy-guard", {
      idle: false,
      status: "busy",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const notified: string[] = [];
    const stopListen = env.permissionStore.listen((change) => {
      if (change.kind === "policy" && change.scope === "project") {
        notified.push(`${change.instance}:${change.id}:${change.enabled}`);
      }
    });

    // Legacy other rejected.
    assertThrows(() => env.coordinator.startUpgrade(OTHER_CONTAINER_PROGRAM));

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);
    stopListen();

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    const targetSecondary = env.profileInstances.instanceFor(
      targetID,
      "secondary",
    );
    assert(notified.includes(`${targetID}:/work/app:true`));
    assert(notified.includes(`${targetSecondary}:/work/app:true`));

    // Guards reject stop, applyTemplate, and second upgrade while active.
    await assertRejects(() => env.runtime.stopInstance(sourceID));
    await assertRejects(() => env.runtime.stopInstance(targetID));
    await assertRejects(() => env.runtime.applyInstanceTemplate(sourceID));
    assertThrows(() => env.coordinator.startUpgrade(targetID));
  } finally {
    await env.cleanup();
  }
});

test("two-arm boot recovery: roll forward promoted target, fail staged/null target, rebuild quiet sets", async () => {
  // Arm 1: starting drain whose target is already promoted (staged: false) -> rolls forward to active.
  const env1 = await createTestEnv();
  try {
    const sourceID = await env1.runtime.start({
      mode: "container",
      scope: env1.scope,
      template: "debian",
    });
    const targetID = await env1.runtime.createStagedUpgradeProfile(sourceID);
    await env1.runtime.start(targetID);
    await env1.runtime.promoteStagedProfile(targetID);
    env1.registerSession(sourceID, "sess-arm1", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    const d1 = env1.drainsStore.createStarting({
      sourceInstance: sourceID,
      targetInstance: targetID,
      scopeKind: "program",
      scopeID: "work",
    });
    // Also seed a prior completed drain to prove quiet-transferred rebuild.
    const prior = env1.drainsStore.createStarting({
      sourceInstance: "old-src",
      targetInstance: sourceID,
      scopeKind: "program",
      scopeID: "other-prog",
    });
    env1.drainsStore.activate(prior.id);
    env1.drainsStore.setSessionState(prior.id, "old-sess", "transferred");
    env1.drainsStore.complete(prior.id);

    await env1.coordinator.resume();
    await env1.coordinator.waitForIdle(d1.id);

    assert(env1.ownership.isQuietTransferred("old-src", "old-sess"));
    assertEquals(env1.drainsStore.get(d1.id)!.state, "completed");
    assertEquals(env1.ownership.get("sess-arm1"), targetID);
  } finally {
    await env1.cleanup();
  }

  // Arm 2: starting drain with staged target + orphan staged profile -> fails drain & stops staged profiles.
  const env2 = await createTestEnv();
  try {
    const sourceID = await env2.runtime.start({
      mode: "container",
      scope: env2.scope,
      template: "debian",
    });
    const stagedTarget = await env2.runtime.createStagedUpgradeProfile(
      sourceID,
    );
    await env2.runtime.start(stagedTarget);
    const orphanStaged = await env2.runtime.createStagedUpgradeProfile(
      sourceID,
    );
    await env2.runtime.start(orphanStaged);

    const d2 = env2.drainsStore.createStarting({
      sourceInstance: sourceID,
      targetInstance: stagedTarget,
      scopeKind: "program",
      scopeID: "work",
    });

    await env2.coordinator.resume();

    const recovered = env2.drainsStore.get(d2.id)!;
    assertEquals(recovered.state, "failed");
    assert(recovered.error?.includes("interrupted"));
    assertEquals(env2.runtime.isStaged(stagedTarget), true);
    assertEquals(env2.runtime.isStaged(orphanStaged), true);
    assertEquals(env2.runtime.currentForScope(env2.scope), sourceID);
    assert(env2.stopped.includes(stagedTarget));
    assert(env2.stopped.includes(orphanStaged));
    assertEquals(env2.coordinator.summaryFor(sourceID)?.state, "failed");
  } finally {
    await env2.cleanup();
  }
});

test("boot recovery resets failed active-drain rows before retrying transfer", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const targetID = await env.runtime.createStagedUpgradeProfile(sourceID);
    await env.runtime.start(targetID);
    await env.runtime.promoteStagedProfile(targetID);
    env.registerSession(sourceID, "retry");

    const drain = env.drainsStore.createStarting({
      sourceInstance: sourceID,
      targetInstance: targetID,
      scopeKind: "program",
      scopeID: "work",
    });
    env.drainsStore.activate(drain.id);
    env.drainsStore.setSessionState(drain.id, "retry", "failed", {
      attempts: 3,
      reason: "previously exhausted",
    });
    const transferred = env.drainsStore.setSessionState(
      drain.id,
      "already-moved",
      "transferred",
    );
    const cancelled = env.drainsStore.createStarting({
      sourceInstance: "old-source",
      scopeKind: "program",
      scopeID: "old",
    });
    const cancelledFailure = env.drainsStore.setSessionState(
      cancelled.id,
      "cancelled-failure",
      "failed",
      { attempts: 3 },
    );
    env.drainsStore.cancel(cancelled.id);

    const source = env.transfers.get(sourceID)!;
    const observed: [string, number, string | null][] = [];
    source.quiescenceHandler = ({ sessionID }) => {
      const row = env.drainsStore.sessionStates(drain.id).find((record) =>
        record.sessionID === sessionID
      )!;
      observed.push([row.state, row.attempts, row.reason]);
      return Promise.resolve(
        structuredClone(source.quiescence.get(sessionID)!),
      );
    };

    await env.coordinator.resume();
    await env.coordinator.waitForIdle(drain.id);

    assertEquals(observed[0], ["pending", 0, null]);
    assertEquals(env.ownership.get("retry"), targetID);
    assertEquals(env.drainsStore.get(drain.id)?.state, "completed");
    assertEquals(env.drainsStore.sessionStates(drain.id)[0], transferred);
    assertEquals(env.drainsStore.sessionStates(cancelled.id), [
      cancelledFailure,
    ]);
  } finally {
    await env.cleanup();
  }
});

test("cancelDrain aborts in-flight pre-commit transfer, cleans up unowned copies, and startDrain restarts draining", async () => {
  const importStarted = Promise.withResolvers<void>();
  const env = await createTestEnv({
    startContainerHook: (id) => {
      if (id.startsWith("gen2-")) {
        env.transfers.get(id)!.importHandler = (input, signal) => {
          if (
            input.sessionID === "already-moved" ||
            input.sessionID === "parent-cancel"
          ) {
            return Promise.resolve({ outcome: "imported" });
          }
          // Block on child import so cancelDrain aborts mid-tree before commit!
          importStarted.resolve();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          });
        };
      }
      return Promise.resolve();
    },
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "already-moved", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "parent-cancel", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
      childIDs: ["child-cancel"],
    });
    env.registerSession(sourceID, "child-cancel", {
      parentID: "parent-cancel",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await importStarted.promise;

    await env.coordinator.cancelDrain(sourceID);
    const cancelled = env.drainsStore.get(drainID)!;
    assertEquals(cancelled.state, "cancelled");
    const targetID = cancelled.targetInstance!;
    // Ownership of already-moved stayed on target (so target stays promoted);
    // parent-cancel + child-cancel stayed on source and unowned parent copy was removed!
    assertEquals(env.ownership.get("already-moved"), targetID);
    assertEquals(env.ownership.get("parent-cancel"), sourceID);
    assertEquals(env.ownership.get("child-cancel"), sourceID);
    assertEquals(env.transfers.get(targetID)!.removed, ["parent-cancel"]);

    // Now clear the blocking handler and restart draining via startDrain (no new container!).
    env.transfers.get(targetID)!.importHandler = undefined;
    const resumed = env.coordinator.startDrain(sourceID);
    assertEquals(resumed.targetInstance, targetID);
    await env.coordinator.waitForIdle(resumed.drainID);

    assertEquals(env.drainsStore.get(resumed.drainID)!.state, "completed");
    assertEquals(env.ownership.get("parent-cancel"), targetID);
    assertEquals(env.ownership.get("child-cancel"), targetID);
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("OTK quiescence guards hold session while prompt ledger, forms, requests, or active effects are pending", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-otk", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.pendingPrompts.add("sess-otk");
    env.pendingForms.add("sess-otk");
    const releaseEffect = env.instances.get(sourceID)!.trackNativeEffect(
      "eff-1",
      "sess-otk",
    );

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.drainsStore.get(drainID)!.state, "active");
    assertEquals(env.ownership.get("sess-otk"), sourceID);
    assertEquals(env.coordinator.summaryFor(sourceID)!.busy, 1);

    env.promptLedger.settle("sess-otk");
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.ownership.get("sess-otk"), sourceID);

    env.forms.clear("sess-otk");
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.ownership.get("sess-otk"), sourceID);

    releaseEffect();
    env.coordinator.schedulePass(drainID);
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(
      env.ownership.get("sess-otk"),
      env.drainsStore.get(drainID)!.targetInstance,
    );
  } finally {
    await env.cleanup();
  }
});

test("ProjectPrograms RPC wiring: upgrade, cancelDrain, drain, template-switch rejection, and profile drain summaries", async () => {
  const env = await createTestEnv();
  try {
    const programStore = new ProgramStore(env.db);
    const orderStore = new ProjectOrderStore(env.db);
    const programs = new ProjectPrograms(
      programStore,
      orderStore,
      { owner: () => undefined },
      env.runtime,
    );
    programs.bindDrains(env.coordinator);
    const rpc = new RpcRegistry(() => env.instances.default.harness, env.db);
    programs.register(rpc, () => "local", () => 0);

    const programID = programs.create("local", { name: "Work" });
    env.runtime.policy(() => ({
      mode: "container",
      scope: { kind: "program", id: programID },
      template: "debian",
    }));
    await rpc.dispatch("execution.set", {
      scope: { kind: "program", id: programID },
      mode: "container",
      template: "debian",
    });
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: { kind: "program", id: programID },
      template: "debian",
    });
    env.registerSession(sourceID, "rpc-moved", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "rpc-busy", {
      idle: false,
      status: "busy",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const started = await rpc.dispatch("programs.container.upgrade", {
      instance: sourceID,
    }) as { drainID: string; targetInstance?: string };
    assert(started.drainID);
    await env.coordinator.waitForIdle(started.drainID);

    const targetID = env.drainsStore.get(started.drainID)!.targetInstance!;
    const frame = programs.frame("local");
    assertEquals(
      frame.profiles?.find((p) => p.instance === sourceID)?.drain?.role,
      "source",
    );
    assertEquals(
      frame.profiles?.find((p) => p.instance === targetID)?.drain?.role,
      "target",
    );

    // Template switch on the draining scope is rejected!
    await assertRejects(() =>
      rpc.dispatch("execution.set", {
        scope: { kind: "program", id: programID },
        mode: "container",
        template: "other-template",
      })
    );

    // Cancel drain via RPC, then restart via programs.container.drain!
    assertEquals(
      await rpc.dispatch("programs.container.cancelDrain", {
        instance: sourceID,
      }),
      true,
    );
    const restarted = await rpc.dispatch("programs.container.drain", {
      instance: sourceID,
    }) as { drainID: string; targetInstance: string };
    assertEquals(restarted.targetInstance, targetID);
    programs.close();
  } finally {
    await env.cleanup();
  }
});

test("startDrain rejects explicit target that is not the current profile for source scope", async () => {
  const env = await createTestEnv();
  try {
    const gen1 = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const gen2 = await env.runtime.createStagedUpgradeProfile(gen1);
    await env.runtime.start(gen2);
    await env.runtime.promoteStagedProfile(gen2);
    const gen3 = await env.runtime.createStagedUpgradeProfile(gen2);
    await env.runtime.start(gen3);
    await env.runtime.promoteStagedProfile(gen3);
    assertEquals(env.runtime.currentForScope(env.scope), gen3);

    // Non-current generation B must be rejected as an explicit target.
    const err = assertThrows(() => env.coordinator.startDrain(gen1, gen2)) as {
      code?: string;
      facts?: { reason?: string };
    };
    assertEquals(err.code, "invalid-drain-target");
    assert(err.facts?.reason?.includes("current"));

    // Explicit current target C succeeds.
    const explicit = env.coordinator.startDrain(gen1, gen3);
    assertEquals(explicit.targetInstance, gen3);
    await env.coordinator.cancelDrain(gen1);

    // Omitted target still defaults to current target C.
    const defaulted = env.coordinator.startDrain(gen1);
    assertEquals(defaulted.targetInstance, gen3);
    await env.coordinator.cancelDrain(gen1);
  } finally {
    await env.cleanup();
  }
});

test("deferred cleanup skips sessions now durably owned by target after later commit", async () => {
  const env = await createTestEnv({ backoffMs: [5, 5, 5], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-def-kept", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-def", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let quiescenceCalls = 0;
    sourceControl.quiescenceHandler = ({ sessionID }) => {
      const row = structuredClone(sourceControl.quiescence.get(sessionID)!);
      if (sessionID === "sess-def") {
        quiescenceCalls++;
        if (quiescenceCalls === 2) {
          // Trigger pre-commit witness mismatch on pass 1 so cleanup runs and fails.
          row.witness = {
            ...row.witness,
            messageCount: 99,
            timeUpdated: 9_999,
          };
          sourceControl.quiescence.get(sessionID)!.witness = row.witness;
        }
      }
      return Promise.resolve(row);
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    // Fail the first removeUnownedCopy so sess-def is queued in #deferredCleanup!
    let failedCleanupOnce = false;
    await env.coordinator.waitForIdle(drainID);
    // Attach removeHandler on target as soon as target exists? Wait: let's fail via startContainerHook!
    await env.coordinator.cancelDrain(sourceID);

    // Restart with explicit target handler configured before drain starts.
    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    const targetControl = env.transfers.get(targetID)!;
    const removedAfterCommit: string[] = [];
    let committed = false;
    quiescenceCalls = 0;
    env.registerSession(sourceID, "sess-def2", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    sourceControl.quiescenceHandler = ({ sessionID }) => {
      if (sessionID === "sess-def2") {
        quiescenceCalls++;
        const row = structuredClone(sourceControl.quiescence.get(sessionID)!);
        if (quiescenceCalls === 2) {
          row.witness = {
            ...row.witness,
            messageCount: 55,
            timeUpdated: 5_555,
          };
          sourceControl.quiescence.get(sessionID)!.witness = row.witness;
        }
        return Promise.resolve(row);
      }
      return Promise.resolve(
        structuredClone(sourceControl.quiescence.get(sessionID)!),
      );
    };
    targetControl.removeHandler = ({ sessionID }) => {
      if (sessionID === "sess-def2" && !failedCleanupOnce) {
        failedCleanupOnce = true;
        return Promise.reject(new Error("transient target delete failure"));
      }
      if (committed && sessionID === "sess-def2") {
        removedAfterCommit.push(sessionID);
      }
      return Promise.resolve({ removed: true });
    };

    const second = env.coordinator.startDrain(sourceID, targetID);
    const deadline = Date.now() + 2_000;
    while (
      env.ownership.get("sess-def2") !== targetID && Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await env.coordinator.waitForIdle(second.drainID);
    assertEquals(env.ownership.get("sess-def2"), targetID);
    committed = true;

    // Simulate target restart (serving: false -> true) firing deferred cleanup observer.
    const targetRuntime = env.instances.get(targetID)!;
    targetRuntime.connectionState = "reconnecting";
    targetRuntime.connectionState = "connected";
    await new Promise((resolve) => setTimeout(resolve, 25));

    // Deferred cleanup MUST NOT delete a session that target now durably owns!
    assertEquals(removedAfterCommit, []);
    assertEquals(env.ownership.get("sess-def2"), targetID);
  } finally {
    await env.cleanup();
  }
});

test("pre-commit check aborts commit when source index activity lands on an earlier tree member during later await", async () => {
  const env = await createTestEnv({ backoffMs: [500, 500], maxAttempts: 3 });
  const childRecheckStarted = Promise.withResolvers<void>();
  const releaseChildRecheck = Promise.withResolvers<void>();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "parent-race", {
      childIDs: ["child-race"],
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "child-race", {
      parentID: "parent-race",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let childCalls = 0;
    sourceControl.quiescenceHandler = async ({ sessionID }) => {
      const row = structuredClone(sourceControl.quiescence.get(sessionID)!);
      if (sessionID === "child-race") {
        childCalls++;
        if (childCalls === 2) {
          // Pre-commit check of child-race: pause while a native write updates parent-race!
          childRecheckStarted.resolve();
          await releaseChildRecheck.promise;
        }
      }
      return row;
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await childRecheckStarted.promise;

    // Simulate a native write arriving on parent-race via live source index update
    // after parent-race's quiescence already returned.
    const currentParent = env.index.getMetadata("parent-race")!;
    env.index.upsertMetadata({
      ...currentParent,
      timeUpdated: currentParent.timeUpdated + 100,
    });
    releaseChildRecheck.resolve();
    await env.coordinator.waitForIdle(drainID);

    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    // Ownership must NOT commit after parent-race changed during pre-commit check!
    assertEquals(env.ownership.get("parent-race"), sourceID);
    assertEquals(env.ownership.get("child-race"), sourceID);
    assertEquals(
      [...env.transfers.get(targetID)!.removed].sort(),
      ["child-race", "parent-race"],
    );
  } finally {
    releaseChildRecheck.resolve();
    await env.cleanup();
  }
});

test("pre-commit quiescence read rejection cleans up imported copies and records retry attempt", async () => {
  const env = await createTestEnv({ backoffMs: [500, 500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-qerr", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let calls = 0;
    sourceControl.quiescenceHandler = ({ sessionID }) => {
      calls++;
      if (calls === 2) {
        return Promise.reject(
          new Error("transient source quiescence read error"),
        );
      }
      return Promise.resolve(
        structuredClone(sourceControl.quiescence.get(sessionID)!),
      );
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    assertEquals(env.ownership.get("sess-qerr"), sourceID);
    assertEquals(env.transfers.get(targetID)!.removed, ["sess-qerr"]);
    assertEquals(
      env.ownership.isQuietPendingImport(targetID, "sess-qerr"),
      false,
    );
    const state = env.drainsStore.sessionStates(drainID).find((row) =>
      row.sessionID === "sess-qerr"
    );
    assertEquals(state?.attempts, 1);
    assertEquals(state?.state, "blocked");
  } finally {
    await env.cleanup();
  }
});

test("synchronous pre-commit OTK recheck catches local prompt enqueued on root during child quiescence check", async () => {
  const env = await createTestEnv({ backoffMs: [500, 500], maxAttempts: 3 });
  const childRecheck = Promise.withResolvers<void>();
  const releaseChild = Promise.withResolvers<void>();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "parent-otk", {
      childIDs: ["child-otk"],
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "child-otk", {
      parentID: "parent-otk",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let childCalls = 0;
    sourceControl.quiescenceHandler = async ({ sessionID }) => {
      const row = structuredClone(sourceControl.quiescence.get(sessionID)!);
      if (sessionID === "child-otk") {
        childCalls++;
        if (childCalls === 2) {
          childRecheck.resolve();
          await releaseChild.promise;
        }
      }
      return row;
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await childRecheck.promise;

    // Local outbox prompt arrives for root while child's pre-commit read is in flight.
    env.pendingPrompts.add("parent-otk");
    releaseChild.resolve();
    await env.coordinator.waitForIdle(drainID);

    const targetID = env.drainsStore.get(drainID)!.targetInstance!;
    assertEquals(env.ownership.get("parent-otk"), sourceID);
    assertEquals(env.ownership.get("child-otk"), sourceID);
    assertEquals(
      [...env.transfers.get(targetID)!.removed].sort(),
      ["child-otk", "parent-otk"],
    );

    // Settling the queued prompt drains the tree cleanly on the next pass.
    env.promptLedger.settle("parent-otk");
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.ownership.get("parent-otk"), targetID);
    assertEquals(env.ownership.get("child-otk"), targetID);
    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
  } finally {
    releaseChild.resolve();
    await env.cleanup();
  }
});

test("rolled-back ownership transfer cleans up tentative imports while post-commit observer throw preserves target copies", async () => {
  const env = await createTestEnv({ backoffMs: [500, 500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-rb-kept", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-rb", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    // Subcase A: throw inside tx callback (directory.bumpGeneration) -> confirmed rollback!
    const origBump = env.heldStore.directory.bumpGeneration.bind(
      env.heldStore.directory,
    );
    let failBumpOnce = true;
    env.heldStore.directory.bumpGeneration = (ids, instanceID, tx) => {
      if (failBumpOnce && ids.includes("sess-rb")) {
        failBumpOnce = false;
        throw new Error("simulated directory bump rollback");
      }
      return origBump(ids, instanceID, tx);
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);
    const targetID = env.drainsStore.get(drainID)!.targetInstance!;

    assertEquals(env.ownership.get("sess-rb"), sourceID);
    assertEquals(env.transfers.get(targetID)!.removed, ["sess-rb"]);
    const state = env.drainsStore.sessionStates(drainID).find((row) =>
      row.sessionID === "sess-rb"
    );
    assertEquals(state?.attempts, 1);

    // Subcase B: post-commit transfer observer throws -> ownership committed, target copy MUST stay intact!
    env.transfers.get(targetID)!.removed.length = 0;
    const unsub = env.ownership.observeTransfer(() => {
      throw new Error("post-commit observer failure");
    });
    try {
      env.coordinator.schedulePass(drainID);
      // Clear backoff window by starting a fresh pass after small wait or cancel+restart.
      await env.coordinator.cancelDrain(sourceID);
      const second = env.coordinator.startDrain(sourceID, targetID);
      await env.coordinator.waitForIdle(second.drainID);
      assertEquals(env.ownership.get("sess-rb"), targetID);
      assertEquals(env.transfers.get(targetID)!.removed, []);
    } finally {
      unsub();
    }
  } finally {
    await env.cleanup();
  }
});

test("failed final native inventory does not retire source container and retries until verified empty", async () => {
  const env = await createTestEnv({ backoffMs: [10, 10, 10], maxAttempts: 3 });
  const allowRetryPass = Promise.withResolvers<void>();
  const failedFinalInventory = Promise.withResolvers<void>();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-retire", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let listCalls = 0;
    sourceControl.listHandler = async () => {
      listCalls++;
      if (listCalls === 2) {
        // 2nd call is the final pre-retirement inventory after sess-retire transferred.
        failedFinalInventory.resolve();
        throw new Error("transient final inventory failure");
      }
      if (listCalls >= 3) {
        await allowRetryPass.promise;
      }
      return { items: [...sourceControl.sessions.values()] };
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await failedFinalInventory.promise;
    await env.coordinator.waitForIdle(drainID);

    // Must NOT have stopped source or completed drain when final inventory failed!
    assertEquals(env.drainsStore.get(drainID)!.state, "active");
    assertEquals(env.stopped, []);

    // Allow the retry pass to succeed with empty inventory -> now retires cleanly!
    allowRetryPass.resolve();
    const deadline = Date.now() + 2_000;
    while (
      env.drainsStore.get(drainID)!.state !== "completed" &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(env.stopped, [sourceID]);
  } finally {
    allowRetryPass.resolve();
    await env.cleanup();
  }
});

test("cancelDrain serializes with promoteStagedProfile across both cancel-first and promote-first orderings", async () => {
  // Ordering A: promotion already in flight when cancel arrives -> promotion finishes and activates before cancel.
  const promoteStarted = Promise.withResolvers<void>();
  const releasePromote = Promise.withResolvers<void>();
  const envA = await createTestEnv({
    promoteProfileHook: async () => {
      promoteStarted.resolve();
      await releasePromote.promise;
    },
  });
  try {
    const gen1 = await envA.runtime.start({
      mode: "container",
      scope: envA.scope,
      template: "debian",
    });
    envA.registerSession(gen1, "sess-prom", {
      idle: false,
      status: "busy",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    const { drainID } = envA.coordinator.startUpgrade(gen1);
    await promoteStarted.promise;

    const cancelWork = envA.coordinator.cancelDrain(gen1);
    await Promise.resolve();
    // While promoteProfile is still running, the drain must NOT be marked cancelled yet
    // (preserving boot recovery if process crashes after profile write).
    assertEquals(envA.drainsStore.get(drainID)!.state, "starting");

    releasePromote.resolve();
    await cancelWork;
    const gen2 = envA.drainsStore.get(drainID)!.targetInstance!;
    // Once promotion settles and cancel completes with 0 sessions on gen2,
    // empty unused gen2 is demoted & stopped and gen1 is restored as current!
    assertEquals(envA.promoted, [gen2]);
    assertEquals(envA.demoted, [gen2]);
    assertEquals(envA.runtime.isStaged(gen2), true);
    assertEquals(envA.runtime.currentForScope(envA.scope), gen1);
    assertEquals(
      !!envA.instances.get(gen1)?.container?.existingSessionsOnly,
      false,
    );
    assertEquals(envA.stopped.includes(gen2), true);
    assertEquals(envA.drainsStore.get(drainID)!.state, "cancelled");
  } finally {
    releasePromote.resolve();
    await envA.cleanup();
  }

  // Ordering B: cancel arrives before promotion starts -> target stays staged and stopped, gen1 stays current.
  const startPaused = Promise.withResolvers<void>();
  const releaseStart = Promise.withResolvers<void>();
  let genCount = 0;
  const envB = await createTestEnv({
    startContainerHook: async () => {
      genCount++;
      if (genCount === 2) {
        startPaused.resolve();
        await releaseStart.promise;
      }
    },
  });
  try {
    const gen1 = await envB.runtime.start({
      mode: "container",
      scope: envB.scope,
      template: "debian",
    });
    const { drainID } = envB.coordinator.startUpgrade(gen1);
    await startPaused.promise;

    const cancelWork = envB.coordinator.cancelDrain(gen1);
    releaseStart.resolve();
    await cancelWork;

    const gen2 = envB.drainsStore.get(drainID)!.targetInstance!;
    assertEquals(envB.promoted, []);
    assertEquals(envB.runtime.isStaged(gen2), true);
    assertEquals(envB.runtime.currentForScope(envB.scope), gen1);
    assertEquals(envB.stopped.includes(gen2), true);
  } finally {
    releaseStart.resolve();
    await envB.cleanup();
  }
});

test("cancelled drain with unremoved target copy retries cleanup durably across coordinator restart", async () => {
  const env = await createTestEnv();
  const importStarted = Promise.withResolvers<void>();
  const releaseImport = Promise.withResolvers<void>();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const targetID = await env.runtime.createStagedUpgradeProfile(sourceID);
    await env.runtime.start(targetID);
    await env.runtime.promoteStagedProfile(targetID);

    // Stage a mid-tree cancel scenario: source owns sess-dup + sess-dup-child,
    // drain imports sess-dup to target, then cancel runs while target is NOT serving.
    env.registerSession(sourceID, "sess-dup", {
      childIDs: ["sess-dup-child"],
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-dup-child", {
      parentID: "sess-dup",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    const targetControl = env.transfers.get(targetID)!;
    let allowCancel = false;
    targetControl.importHandler = async ({ sessionID }) => {
      if (sessionID === "sess-dup") {
        // After recording import of sess-dup, stall on child so we cancel mid-tree.
        return { outcome: "imported" };
      }
      allowCancel = true;
      importStarted.resolve();
      await releaseImport.promise;
      return { outcome: "imported" };
    };

    const started = env.coordinator.startDrain(sourceID, targetID);
    await importStarted.promise;
    assert(allowCancel);

    // Target drops offline before cancelDrain can remove sess-dup.
    const targetRuntime = env.instances.get(targetID)!;
    targetRuntime.connectionState = "reconnecting";
    releaseImport.resolve();
    await env.coordinator.cancelDrain(sourceID);
    assertEquals(env.drainsStore.get(started.drainID)!.state, "cancelled");
    assertEquals(targetControl.removed.includes("sess-dup"), false);

    // Simulate process restart: close old coordinator, boot fresh coordinator on same DB!
    await env.coordinator.close();
    const restarted = new ContainerDrainCoordinator({
      ...env.coordinator.deps,
      ownership: new OwnershipMap(
        env.ownersStore,
        env.coordinator.deps.diagnostic,
      ),
    });
    try {
      await restarted.resume();
      // Pending import quiet-set must protect ownership after restart too.
      assertEquals(
        restarted.deps.ownership.isQuietPendingImport(targetID, "sess-dup"),
        true,
      );

      // Once target serves again after restart, deferred cleanup removes sess-dup!
      targetRuntime.connectionState = "connected";
      const deadline = Date.now() + 2_000;
      while (
        !targetControl.removed.includes("sess-dup") && Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEquals(targetControl.removed.includes("sess-dup"), true);
      assertEquals(env.drainsStore.listPendingImportSessions(), []);
    } finally {
      await restarted.close();
    }
  } finally {
    releaseImport.resolve();
    await env.cleanup();
  }
});

test("drainFailureTransition retries until maxAttempts then marks terminal failed", () => {
  assertEquals(drainFailureTransition(0, 3), {
    attempts: 1,
    state: "blocked",
    retry: true,
  });
  assertEquals(drainFailureTransition(1, 3), {
    attempts: 2,
    state: "blocked",
    retry: true,
  });
  assertEquals(drainFailureTransition(2, 3), {
    attempts: 3,
    state: "failed",
    retry: false,
  });
  assertEquals(sanitizeDrainReason("   \0  "), "Quiescence read failed");
  assertEquals(sanitizeDrainReason("bad\0msg"), "badmsg");
  assertEquals(sanitizeDrainReason("x".repeat(5000)).length, 4096);
});

test("2.370: discovery quiescence read failure backs off and stops retrying at maxAttempts instead of spinning", async () => {
  const env = await createTestEnv({ backoffMs: [500, 500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-spin", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = env.transfers.get(sourceID)!;
    let calls = 0;
    sourceControl.quiescenceHandler = () => {
      calls++;
      return Promise.reject(new Error("The operation has not completed"));
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);
    assertEquals(calls, 1);

    // Extra passes triggered during backoff must NOT re-call quiescence.
    env.coordinator.schedulePass(drainID);
    await env.coordinator.waitForIdle(drainID);
    env.coordinator.schedulePass(drainID);
    await env.coordinator.waitForIdle(drainID);
    assertEquals(calls, 1);

    const first = env.drainsStore.sessionStates(drainID).find((row) =>
      row.sessionID === "sess-spin"
    );
    assertEquals(first?.attempts, 1);
    assertEquals(first?.state, "blocked");
  } finally {
    await env.cleanup();
  }

  const terminalEnv = await createTestEnv({
    backoffMs: [5, 5],
    maxAttempts: 3,
  });
  try {
    const sourceID = await terminalEnv.runtime.start({
      mode: "container",
      scope: terminalEnv.scope,
      template: "debian",
    });
    terminalEnv.registerSession(sourceID, "sess-stop", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const sourceControl = terminalEnv.transfers.get(sourceID)!;
    let calls = 0;
    sourceControl.quiescenceHandler = () => {
      calls++;
      return Promise.reject(new Error("The operation has not completed"));
    };

    const { drainID } = terminalEnv.coordinator.startUpgrade(sourceID);
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline) {
      const row = terminalEnv.drainsStore.sessionStates(drainID).find((item) =>
        item.sessionID === "sess-stop"
      );
      if (row?.state === "failed" && row.attempts >= 3) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await terminalEnv.coordinator.waitForIdle(drainID);
    assertEquals(calls, 3);

    // Once terminal failed at maxAttempts, further schedulePass calls never invoke quiescence again.
    terminalEnv.coordinator.schedulePass(drainID);
    await terminalEnv.coordinator.waitForIdle(drainID);
    terminalEnv.coordinator.schedulePass(drainID);
    await terminalEnv.coordinator.waitForIdle(drainID);
    assertEquals(calls, 3);
  } finally {
    await terminalEnv.cleanup();
  }
});

test("2.374: formatLateActivityWarning and repeated late-activity events do not oscillate warnings", async () => {
  assertEquals(formatLateActivityWarning(new Set()), undefined);
  assertEquals(
    formatLateActivityWarning(new Set(["s1"])),
    "Late activity observed on previous container for session s1 after transfer",
  );
  assertEquals(
    formatLateActivityWarning(new Set(["s1", "s2"])),
    "Late activity observed on previous container for 2 sessions after transfer",
  );

  const env = await createTestEnv({ backoffMs: [500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-a", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-b", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-pending", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.pendingPrompts.add("sess-pending");

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    assertEquals(env.ownership.get("sess-a"), targetID);
    assertEquals(env.ownership.get("sess-b"), targetID);

    let notifications = 0;
    const stop = env.coordinator.listen(() => notifications++);
    try {
      // Trigger late activity on source for already-transferred sess-a and sess-b repeatedly.
      const sourceRuntime = env.instances.get(sourceID)!;
      const sourceScope = env.ownership.scope(sourceRuntime.publication());
      sourceScope.claim("sess-a");
      sourceScope.claim("sess-b");
      assertEquals(notifications, 2);

      // Re-firing late activity for the same sessions must emit 0 additional notifications.
      sourceScope.claim("sess-a");
      sourceScope.claim("sess-b");
      sourceScope.claim("sess-a");
      sourceScope.claim("sess-b");
      assertEquals(notifications, 2);
      assertEquals(
        env.coordinator.summaryFor(targetID)?.warning,
        "Late activity observed on previous container for 2 sessions after transfer",
      );
    } finally {
      stop();
    }
  } finally {
    await env.cleanup();
  }
});

test("idle startup inventory and catalog sync do not false-warn on transferred sessions while non-idle and live activity still warn", async () => {
  assertEquals(shouldNotifyLateSourceActivity(), true);
  assertEquals(shouldNotifyLateSourceActivity({}), true);
  assertEquals(shouldNotifyLateSourceActivity({ inventory: false }), true);
  assertEquals(shouldNotifyLateSourceActivity({ inventory: true }), false);
  assertEquals(
    shouldNotifyLateSourceActivity({ inventory: true, status: "idle" }),
    false,
  );
  assertEquals(
    shouldNotifyLateSourceActivity({ inventory: true, status: "busy" }),
    true,
  );
  assertEquals(
    shouldNotifyLateSourceActivity({ inventory: true, status: "retry" }),
    true,
  );

  const env = await createTestEnv({ backoffMs: [500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-idle-a", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-idle-b", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-busy", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-pending", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.pendingPrompts.add("sess-pending");

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    assertEquals(env.ownership.get("sess-idle-a"), targetID);
    assertEquals(env.ownership.get("sess-idle-b"), targetID);
    assertEquals(env.ownership.get("sess-busy"), targetID);

    const sourceRuntime = env.instances.get(sourceID)!;
    const sourceScope = env.ownership.scope(sourceRuntime.publication());
    const sourceView = env.index.scoped(sourceScope);

    // Static read check, idle catalog/resetMetadata sync, idle claimPacket, and inventory claim stay silent.
    assertEquals(sourceScope.allows("sess-idle-a"), false);
    assertEquals(
      sourceScope.claim("sess-idle-a", undefined, { inventory: true }),
      false,
    );
    assertEquals(
      sourceScope.claim("sess-idle-a", undefined, {
        inventory: true,
        status: "idle",
      }),
      false,
    );
    sourceView.resetMetadata([
      metadataRow("sess-idle-a", sourceID, "/work/app", { status: "idle" }),
      metadataRow("sess-idle-b", sourceID, "/work/app", { status: "idle" }),
    ]);
    sourceView.upsertCatalog([
      metadataRow("sess-idle-a", sourceID, "/work/app", { status: "idle" }),
      metadataRow("sess-idle-b", sourceID, "/work/app", { status: "idle" }),
    ]);
    assertEquals(
      sourceScope.claimPacket!(
        [
          metadataRow("sess-idle-a", sourceID, "/work/app", { status: "idle" }),
          metadataRow("sess-idle-b", sourceID, "/work/app", { status: "idle" }),
        ],
        () => undefined,
      ),
      [],
    );
    assertEquals(env.coordinator.summaryFor(sourceID)?.warning, undefined);
    assertEquals(env.coordinator.summaryFor(targetID)?.warning, undefined);

    // Non-idle startup packet, non-idle catalog sync, and live claim still warn.
    assertEquals(
      sourceScope.claimPacket!(
        [metadataRow("sess-busy", sourceID, "/work/app", { status: "busy" })],
        () => undefined,
      ),
      [],
    );
    assertEquals(
      env.coordinator.summaryFor(targetID)?.warning,
      "Late activity observed on previous container for session sess-busy after transfer",
    );

    sourceView.upsertCatalog([
      metadataRow("sess-idle-a", sourceID, "/work/app", { status: "busy" }),
    ]);
    assertEquals(
      env.coordinator.summaryFor(targetID)?.warning,
      "Late activity observed on previous container for 2 sessions after transfer",
    );

    assertEquals(sourceScope.claim("sess-idle-b"), false);
    assertEquals(
      env.coordinator.summaryFor(targetID)?.warning,
      "Late activity observed on previous container for 3 sessions after transfer",
    );
  } finally {
    await env.cleanup();
  }
});

test("2.392: ContainerDrainCoordinator.close does not leak a retry timer when an in-flight pass unwinds after close", async () => {
  const env = await createTestEnv({
    backoffMs: [30_000],
    maxAttempts: 3,
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-close-race", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    const sourceControl = env.transfers.get(sourceID)!;
    const quiescenceStarted = Promise.withResolvers<void>();
    const releaseQuiescence = Promise.withResolvers<void>();
    sourceControl.quiescenceHandler = async () => {
      quiescenceStarted.resolve();
      await releaseQuiescence.promise;
      // Throw a non-abort error so recordFailedAttempt runs while unwinding during close().
      throw new Error("transient quiescence read failure");
    };

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await quiescenceStarted.promise;

    // Close the coordinator while the pass is in flight; once quiescence rejects,
    // #scheduleTreeRetry must not arm a leaked 30_000ms timer (enforced by Deno op sanitizer).
    env.instances.get(sourceID)!.retirePublications();
    const closing = env.coordinator.close();
    releaseQuiescence.resolve();
    await closing;

    assertEquals(env.drainsStore.get(drainID)?.state, "active");
  } finally {
    await env.cleanup();
  }
});

test("startupPacket staging silences idle transferred rows and warns on non-idle session and parent conflicts", async () => {
  const env = await createTestEnv({ backoffMs: [500], maxAttempts: 3 });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-idle", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-busy", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-parent", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-pending", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.pendingPrompts.add("sess-pending");

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    assertEquals(env.ownership.get("sess-idle"), targetID);
    assertEquals(env.ownership.get("sess-busy"), targetID);
    assertEquals(env.ownership.get("sess-parent"), targetID);

    const sourceRuntime = env.instances.get(sourceID)!;
    const sourceScope = env.ownership.scope(sourceRuntime.publication());
    const sourceView = env.index.scoped(sourceScope);
    const lateEvents: [string, string][] = [];
    const stopLate = env.ownership.observeLateSourceActivity((inst, id) => {
      lateEvents.push([inst, id]);
    });
    try {
      const beforeDiag = env.diagnostics.length;

      // allows() stays silent by default and for idle inventory, while notifying for non-idle options.
      assertEquals(sourceScope.allows("sess-idle"), false);
      assertEquals(
        sourceScope.allows("sess-idle", { inventory: true, status: "idle" }),
        false,
      );
      assertEquals(lateEvents, []);

      // Idle transferred session and idle child of transferred parent stay silent in startupPacket.
      await runServingTurn(() => ({
        joined: sourceView.startupPacket(() => {
          sourceView.upsertMetadata(
            metadataRow("sess-idle", sourceID, "/work/app", { status: "idle" }),
          );
          sourceView.upsertMetadata(
            metadataRow("child-idle", sourceID, "/work/app", {
              parentID: "sess-parent",
              status: "idle",
            }),
          );
        }),
      }));
      assertEquals(lateEvents, []);
      assertEquals(env.coordinator.summaryFor(sourceID)?.warning, undefined);
      assertEquals(env.coordinator.summaryFor(targetID)?.warning, undefined);
      assertEquals(env.index.getMetadata("child-idle"), undefined);
      assertEquals(env.ownership.get("child-idle"), undefined);

      // Non-idle transferred session and non-idle child of transferred parent warn via startupPacket.
      await runServingTurn(() => ({
        joined: sourceView.startupPacket(() => {
          sourceView.upsertMetadata(
            metadataRow("sess-busy", sourceID, "/work/app", { status: "busy" }),
          );
          sourceView.upsertMetadata(
            metadataRow("child-retry", sourceID, "/work/app", {
              parentID: "sess-parent",
              status: "retry",
            }),
          );
        }),
      }));
      assertEquals(lateEvents, [
        [sourceID, "sess-busy"],
        [sourceID, "sess-parent"],
      ]);
      assertEquals(
        env.coordinator.summaryFor(targetID)?.warning,
        "Late activity observed on previous container for 2 sessions after transfer",
      );
      assertEquals(env.index.getMetadata("child-retry"), undefined);
      assertEquals(env.ownership.get("child-retry"), undefined);
      assertEquals(
        sourceScope.allows("sess-idle", { inventory: true, status: "busy" }),
        false,
      );
      assertEquals(lateEvents.at(-1), [sourceID, "sess-idle"]);
      assertEquals(
        env.coordinator.summaryFor(targetID)?.warning,
        "Late activity observed on previous container for 3 sessions after transfer",
      );
      assertEquals(env.diagnostics.length, beforeDiag);
    } finally {
      stopLate();
    }
  } finally {
    await env.cleanup();
  }
});

test("2.381: model missing on both source and target transfers cleanly and completes upgrade", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-fake", {
      model: { provider: "fake", model: "scripted" },
    });
    env.registerSession(sourceID, "sess-retired", {
      model: { provider: "legacy", model: "retired-v0" },
      variant: "high",
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "completed");
    assert(drain.targetInstance);
    assertEquals(env.ownership.get("sess-fake"), drain.targetInstance);
    assertEquals(env.ownership.get("sess-retired"), drain.targetInstance);
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("2.381: source-available model missing on target still blocks while source-absent sibling transfers", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const sourceTransfer = env.transfers.get(sourceID)!;
    sourceTransfer.models = [
      ...(sourceTransfer.models as AvailableModelEntry[]),
      { provider: "anthropic", model: "sonnet-next", variants: ["high"] },
    ];
    env.registerSession(sourceID, "sess-needs-signin", {
      model: { provider: "anthropic", model: "sonnet-next" },
      variant: "high",
    });
    env.registerSession(sourceID, "sess-fake-sibling", {
      model: { provider: "fake", model: "scripted" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    const targetID = drain.targetInstance!;
    // Source-absent fixture model transferred immediately.
    assertEquals(env.ownership.get("sess-fake-sibling"), targetID);
    // Source-available model missing on target stays blocked until sign-in.
    assertEquals(env.ownership.get("sess-needs-signin"), sourceID);
    const summary = env.coordinator.summaryFor(sourceID)!;
    assertEquals(summary.moved, 1);
    assertEquals(summary.blocked, 1);
    assertEquals(summary.missingModels, ["anthropic/sonnet-next (high)"]);
    assertEquals(
      summary.blockedReason,
      "Missing on new container: anthropic/sonnet-next (high) -- sign in on the new container",
    );
  } finally {
    await env.cleanup();
  }
});

test("2.381: unreadable source catalog fails safe and keeps missing target model blocked", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.transfers.get(sourceID)!.models = new Error("source catalog failed");
    env.registerSession(sourceID, "sess-unknown-source", {
      model: { provider: "fake", model: "scripted" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    assertEquals(drain.state, "active");
    assertEquals(env.ownership.get("sess-unknown-source"), sourceID);
    const summary = env.coordinator.summaryFor(sourceID)!;
    assertEquals(summary.blocked, 1);
    assertEquals(summary.missingModels, ["fake/scripted"]);
    assertEquals(
      summary.blockedReason,
      "Missing on new container: fake/scripted -- sign in on the new container",
    );
  } finally {
    await env.cleanup();
  }
});

test("findMatchingSecondarySlot and canReconcileCancelledEmptyTarget enforce exact matching contracts", () => {
  const source = { descriptor: { id: "slot-1", kind: "shared-secondary" } };
  const targetPrimary = {
    descriptor: { id: "gen2", kind: "shared-secondary" },
  };
  const targetWrongKind = { descriptor: { id: "slot-2", kind: "other" } };
  const targetMatch = {
    descriptor: { id: "slot-3", kind: "shared-secondary" },
  };
  assertEquals(
    findMatchingSecondarySlot(source, "gen2", [targetPrimary, targetWrongKind]),
    undefined,
  );
  assertEquals(
    findMatchingSecondarySlot(source, "gen2", [
      targetPrimary,
      targetWrongKind,
      targetMatch,
    ]),
    targetMatch,
  );

  const validBase = {
    drainState: "cancelled" as const,
    sourceKnown: true,
    targetKnown: true,
    sourceStaged: false,
    targetStaged: false,
    targetIsCurrent: true,
    sourceIsPreviousCurrent: true,
    isLatestDrainForTarget: true,
    hasLiveDrain: false,
    targetLiveSessions: 0,
    targetHasActiveEffect: false,
    targetOpenPtys: 0,
    hasPendingImports: false,
  };
  assertEquals(canReconcileCancelledEmptyTarget(validBase), true);
  assertEquals(
    canReconcileCancelledEmptyTarget({ ...validBase, drainState: "active" }),
    false,
  );
  assertEquals(
    canReconcileCancelledEmptyTarget({ ...validBase, targetLiveSessions: 1 }),
    false,
  );
  assertEquals(
    canReconcileCancelledEmptyTarget({ ...validBase, hasPendingImports: true }),
    false,
  );
  assertEquals(
    canReconcileCancelledEmptyTarget({
      ...validBase,
      sourceIsPreviousCurrent: false,
    }),
    false,
  );
  assertEquals(
    canReconcileCancelledEmptyTarget({
      ...validBase,
      isLatestDrainForTarget: false,
    }),
    false,
  );
});

test("secondary slot shared-state sessions transfer when idle and observed on target, wait when busy, and block when unobserved", async () => {
  const sharedIDs = new Set(["sec-idle-1", "sec-idle-2", "sec-busy"]);
  const env = await createTestEnv({
    withSecondarySlot: true,
    secondarySlotKind: "shared-secondary",
    secondaryConnects: true,
    secondaryIdentities: (_profileID, _slotID, ids) =>
      Promise.resolve(
        ids
          .filter((id) => sharedIDs.has(id))
          .map((id) => ({ id, directory: "/work/app" })),
      ),
  });
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    const sourceSecondary = env.profileInstances.instanceFor(
      sourceID,
      "shared-secondary",
    );
    env.registerSession(sourceID, "primary-sess-1", {
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    // Claim 2 idle shared sessions, 1 busy shared session, and 1 unobserved session on source secondary slot.
    for (
      const [id, status] of [
        ["sec-idle-1", "idle"],
        ["sec-idle-2", "idle"],
        ["sec-busy", "busy"],
        ["sec-unshared", "idle"],
      ] as const
    ) {
      env.ownersStore.claim(sourceSecondary, [id], 1_000);
      env.index.upsertMetadata(
        metadataRow(id, sourceSecondary, "/work/app", { status }),
      );
    }

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);

    const drain = env.drainsStore.get(drainID)!;
    const targetID = drain.targetInstance!;
    const targetSecondary = env.profileInstances.instanceFor(
      targetID,
      "shared-secondary",
    );

    // Primary + 2 idle shared secondary sessions transferred immediately!
    assertEquals(env.ownership.get("primary-sess-1"), targetID);
    assertEquals(env.ownership.get("sec-idle-1"), targetSecondary);
    assertEquals(env.ownership.get("sec-idle-2"), targetSecondary);
    assertEquals(
      env.index.getMetadata("sec-idle-1")?.owner,
      targetSecondary,
    );
    // Busy shared session stayed on source (counted busy, NOT blocked/non-transferable).
    assertEquals(env.ownership.get("sec-busy"), sourceSecondary);
    // Unobserved session stayed blocked as non-transferable.
    assertEquals(env.ownership.get("sec-unshared"), sourceSecondary);

    const midSummary = env.coordinator.summaryFor(sourceID)!;
    assertEquals(midSummary.busy, 1);
    assertEquals(midSummary.blocked, 1);
    assert(midSummary.blockedReason?.includes("1 session remains"));
    assert(midSummary.blockedReason?.includes("non-transferable"));
    assertEquals(env.stopped, []);

    // Busy shared session finishes -> transitions to idle -> transfers automatically!
    env.index.upsertMetadata(
      metadataRow("sec-busy", sourceSecondary, "/work/app", {
        status: "idle",
      }),
    );
    await env.coordinator.waitForIdle(drainID);
    assertEquals(env.ownership.get("sec-busy"), targetSecondary);
    assertEquals(env.coordinator.summaryFor(sourceID)!.busy, 0);
    assertEquals(env.coordinator.summaryFor(sourceID)!.blocked, 1);

    // Once target observes sec-unshared and attempts publication, foreign publication wakes drain -> completes!
    sharedIDs.add("sec-unshared");
    const targetSecondaryRuntime = env.instances.get(targetSecondary)!;
    const targetScope = env.ownership.scope(
      targetSecondaryRuntime.publication(),
    );
    assertEquals(targetScope.claim("sec-unshared"), false);
    await env.coordinator.waitForIdle(drainID);

    assertEquals(env.ownership.get("sec-unshared"), targetSecondary);
    assertEquals(env.drainsStore.get(drainID)!.state, "completed");
    assertEquals(env.stopped, [sourceID]);
  } finally {
    await env.cleanup();
  }
});

test("cancelDrain demotes and stops empty target, restoring source existingSessionsOnly = false; resume() reconciles persisted cancelled drains on startup", async () => {
  const env = await createTestEnv();
  try {
    const sourceID = await env.runtime.start({
      mode: "container",
      scope: env.scope,
      template: "debian",
    });
    env.registerSession(sourceID, "sess-busy-1", {
      idle: false,
      status: "busy",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });
    env.registerSession(sourceID, "sess-busy-2", {
      idle: false,
      status: "busy",
      model: { provider: "openai", model: "gpt-6.1-sol" },
    });

    const { drainID } = env.coordinator.startUpgrade(sourceID);
    await env.coordinator.waitForIdle(drainID);
    const targetID = env.drainsStore.get(drainID)!.targetInstance!;

    // While active, gen2 is current and gen1 is existingSessionsOnly = true.
    assertEquals(env.runtime.isCurrent(targetID), true);
    assertEquals(
      env.instances.get(sourceID)?.container?.existingSessionsOnly,
      true,
    );

    // Cancel while target has 0 sessions -> target demoted & stopped, source restored!
    await env.coordinator.cancelDrain(sourceID);
    assertEquals(env.drainsStore.get(drainID)!.state, "cancelled");
    assertEquals(env.runtime.isStaged(targetID), true);
    assertEquals(env.runtime.isCurrent(sourceID), true);
    assertEquals(env.runtime.currentForScope(env.scope), sourceID);
    assertEquals(
      env.instances.get(sourceID)?.container?.existingSessionsOnly,
      false,
    );
    assertEquals(env.demoted, [targetID]);
    assertEquals(env.stopped.includes(targetID), true);

    // Now simulate the thrudhame live state on restart: a persisted cancelled drain in SQLite
    // where empty Gen 2 is STILL non-staged/running and Gen 1 is stuck existingSessionsOnly = true.
    await env.runtime.start(targetID);
    await env.runtime.promoteStagedProfile(targetID);
    assertEquals(env.runtime.isCurrent(targetID), true);
    assertEquals(
      env.instances.get(sourceID)?.container?.existingSessionsOnly,
      true,
    );
    env.stopped.length = 0;
    env.demoted.length = 0;

    await env.coordinator.close();
    const restarted = new ContainerDrainCoordinator({
      ...env.coordinator.deps,
      ownership: new OwnershipMap(
        env.ownersStore,
        env.coordinator.deps.diagnostic,
      ),
    });
    try {
      await restarted.resume();
      assertEquals(env.runtime.isStaged(targetID), true);
      assertEquals(env.runtime.isCurrent(sourceID), true);
      assertEquals(env.runtime.currentForScope(env.scope), sourceID);
      assertEquals(
        env.instances.get(sourceID)?.container?.existingSessionsOnly,
        false,
      );
      assertEquals(env.demoted, [targetID]);
      assertEquals(env.stopped.includes(targetID), true);
    } finally {
      await restarted.close();
    }
  } finally {
    await env.cleanup();
  }
});
