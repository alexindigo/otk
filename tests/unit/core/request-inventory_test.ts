// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  computeTargetsMigrations,
  ComputeTargetsStore,
  Finishes,
  finishesMigrations,
  Frecency,
  frecencyMigrations,
  imageRootGrantsMigrations,
  ImageRootGrantsStore,
  OtkDb,
  pluginPolicyMigrations,
  pluginStorageMigrations,
  Prefs,
  prefsMigrations,
  programsMigrations,
  ProgramStore,
  Projects,
  projectsMigrations,
  ProjectTemplates,
  projectTemplatesMigrations,
  promptLedgerMigrations,
  Requests,
  requestsMigrations,
  SavedBranches,
  savedBranchesMigrations,
  Seen,
  seenMigrations,
  signingMigrations,
  SigningStore,
  Tasks,
  tasksMigrations,
} from "@otk/store";
import type {
  RequestEvent,
  RpcMethod,
  RpcParams,
  RpcResult,
} from "@otk/protocol";
import { createRequestMetadata, requestFingerprint } from "@otk/protocol";
import {
  frecencyOptions,
  IndexStore,
  prefsOptions,
  registerFrecency,
  registerLayout,
  registerPrefs,
  RequestCoordinator,
  RpcRegistry,
} from "../../../core/mod.ts";
import { InboxFeature } from "../../../core/features/inbox.ts";
import { SigningHolder } from "../../../core/features/signing-holder.ts";
import { NavigationDefault } from "../../../core/features/navigation-default.ts";
import { InlineImages } from "../../../core/files/inline-images.ts";
import { ImageRoots } from "../../../core/files/image-roots.ts";
import { test } from "../../support/resources.ts";
import { registerCatalogs } from "../../../core/features/catalogs.ts";
import { createCatalogCodecs } from "@otk/protocol";
import * as Core from "../../../core/mod.ts";
import { PermissionFeature } from "../../../core/features/approvals.ts";
import { registerDigests } from "../../../core/features/digests.ts";
import { registerProjectEdit } from "../../../core/features/project-edit.ts";
import { registerProviders } from "../../../core/features/providers.ts";
import { ProgramContainerRuntime } from "../../../core/features/program-container-runtime.ts";
import { registerSavedBranches } from "../../../core/features/saved-branches.ts";
import { permissionMigrations, PermissionStore } from "@otk/store";
import { cfg, fixture } from "./support.ts";
import { registerTerminals } from "../../../core/features/terminals.ts";
import { TerminalHost } from "../../../core/terminals/host.ts";
import { registerTaskImages } from "../../../core/features/task-images.ts";
import { registerRag } from "../../../core/features/rag.ts";
import { TargetsFeature } from "../../../core/features/targets.ts";
import { PluginFeature } from "../../../core/plugins/feature.ts";
import { PeerMessagingFeature } from "../../../core/features/peer-messaging.ts";
import { registerStorageUsage } from "../../../core/features/storage-usage.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { SigningPeers } from "../../../core/peers/pool.ts";
import { WebSocketPeerTransport } from "../../../core/peers/websocket.ts";
import {
  admissionClass,
  requestLane,
} from "../../../core/requests/admission.ts";

const programMethods = [
  "programs.create",
  "programs.rename",
  "programs.delete",
  "programs.move",
  "programs.assign",
  "programs.auto",
  "programs.container",
  "execution.set",
  "signing.peers.accept",
  "signing.peers.add",
  "signing.peers.remove",
  "signing.set",
  "signing.sshHosts.remove",
  "signing.sshHosts.upsert",
  "signing.volunteer",
] as const;

function navigation(inbox: InboxFeature): NavigationDefault {
  return new NavigationDefault({
    hierarchy: inbox.index.hierarchy,
    scopes: (directory) =>
      inbox.summaries.values.get(directory)?.scopes ?? [directory],
    entries: (directory) => inbox.index.catalog(directory),
    status: (id) => inbox.navigationStatus(id),
  });
}

async function composition(withContainerLifecycle = false) {
  const db = new OtkDb(await fixture(), [
    projectsMigrations,
    programsMigrations,
    signingMigrations,
    tasksMigrations,
    seenMigrations,
    finishesMigrations,
    projectTemplatesMigrations,
    requestsMigrations,
    promptLedgerMigrations,
    savedBranchesMigrations,
    prefsMigrations,
    frecencyMigrations,
    permissionMigrations,
    pluginPolicyMigrations,
    pluginStorageMigrations,
    computeTargetsMigrations,
    imageRootGrantsMigrations,
  ], { busyms: 5000 });
  let now = 100;
  const signing = new SigningStore(db);
  const holder = new SigningHolder(signing, () => Promise.resolve([]));
  const stores = {
    projects: new Projects(db, () => ++now),
    programs: new ProgramStore(db, signing),
    signing: holder,
    signingPeers: new SigningPeers(signing, new WebSocketPeerTransport(), {
      id: holder.id,
      label: "Inventory fixture",
      offers: () => [],
      refresh: () => holder.refresh(),
      sign: (key, data, flags) => holder.sign(key, data, flags),
    }),
    tasks: new Tasks(db),
    seen: new Seen(db, () => ++now),
    finishes: new Finishes(db),
    templates: new ProjectTemplates(db),
  };
  const harness = {
    core: {
      getSession: (id: string) => Promise.resolve({ id, directory: "/p" }),
      identities: (ids: readonly string[]) =>
        Promise.resolve(ids.map((id) => ({ id, directory: "/p" }))),
    },
    capabilities: {},
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, db);
  const container = new ProgramContainerRuntime(
    "opencode-debian",
    [],
    undefined,
    withContainerLifecycle
      ? () => Promise.reject(new Error("Inventory does not launch containers"))
      : undefined,
    undefined,
    withContainerLifecycle
      ? {
        reload: () => Promise.resolve([]),
        edit: () =>
          Promise.reject(new Error("Inventory does not edit templates")),
        prepare: () => Promise.resolve([]),
        merge: () => [],
        project: () => [],
        fingerprint: () => undefined,
      }
      : undefined,
  );
  if (withContainerLifecycle) {
    container.bindLifecycle({
      startContainer: () => Promise.resolve(),
      stopContainer: () => Promise.resolve(),
    });
  }
  const inbox = new InboxFeature(
    stores,
    new IndexStore(),
    "local",
    () => Promise.resolve([]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    container,
  );
  inbox.register(registry);
  const prefs = new Prefs(db, prefsOptions),
    frecency = new Frecency(db, frecencyOptions);
  registerPrefs(registry, harness, prefs);
  registerLayout(registry, prefs, navigation(inbox));
  registerFrecency(registry, harness, frecency);
  const receipts = new Requests(db);
  const coordinator = (fingerprint?: (canonical: string) => Promise<string>) =>
    new RequestCoordinator({
      registry,
      receipts,
      policy: cfg().requests,
      fingerprint,
    });
  return {
    db,
    stores,
    registry,
    inbox,
    prefs,
    frecency,
    receipts,
    coordinator,
  };
}

test("metadata feature registrations declare local atomic recovery and volatile read policies", async () => {
  const f = await composition();
  const local = [
    "tasks.rename",
    "tasks.reorder",
    "tasks.close",
    "tasks.open",
    "tasks.removeSession",
    "projects.add",
    "projects.inactive",
    "projects.move",
    "projects.visit",
    "projects.templates",
    ...programMethods,
    "prefs.set",
    "layout.patch",
    "layout.location",
    "layout.project",
    "layout.tree",
  ];
  const prepared = [
    "tasks.create",
    "tasks.promote",
    "tasks.addSession",
    "tasks.moveSession",
    "tasks.sessions",
    "sessions.seen",
    "sessions.opened",
    "sessions.acknowledge",
    "frecency.bump",
  ];
  const reads = [
    "execution.get",
    "signing.state",
    "navigation.default",
    "inbox.get",
    "projects.list",
    "projects.scan",
    "tasks.list",
    "tasks.sessionsList",
    "tasks.destination",
    "tasks.select",
    "sessions.finishes",
    "prefs.get",
    "frecency.list",
  ];
  try {
    for (const method of local) {
      assertEquals(f.registry.policy(method)?.kind, "local", method);
    }
    for (const method of prepared) {
      assertEquals(f.registry.policy(method)?.kind, "prepared-local", method);
    }
    for (
      const method of [
        "tasks.addSession",
        "tasks.moveSession",
        "tasks.removeSession",
        "tasks.sessions",
      ]
    ) {
      assertEquals(f.registry.policy(method)?.ordering, "target", method);
    }
    assertEquals(f.registry.policy("tasks.close")?.ordering, undefined);
    for (const method of reads) {
      const policy = f.registry.policy(method);
      assertEquals(policy?.kind, "read", method);
      assertEquals(policy?.receipt({}), undefined, method);
    }
    assertEquals(
      new Set([
        ...local,
        ...prepared,
        ...reads,
        "tasks.createSession",
      ]),
      new Set(f.registry.methods()),
    );
  } finally {
    f.inbox.close();
    await f.db.close();
  }
});

for (const history of [false, true]) {
  test(`Revert and Restore remain independent; branch preservation requires prompt history: ${history}`, async () => {
    const f = await composition();
    const entry = {
      input: "Exact\n  prompt",
      mode: "normal" as const,
      parts: [],
      time: 1,
    };
    const harness = {
      ...f.registry.context.harness,
      capabilities: {
        revert: {},
        revertCode: {},
        restore: {},
        ...(history
          ? {
            history: {
              entry: () => Promise.resolve(entry),
              listHistory: () => Promise.resolve([]),
              attachments: () => Promise.resolve([]),
            },
          }
          : {}),
      },
    } as unknown as Harness;
    const rpc = new RpcRegistry(harness, f.db);
    Core.registerHistory(rpc, harness);
    Core.registerRevert(rpc, harness);
    try {
      assertEquals(
        rpc.methods().sort(),
        [
          "session.revert",
          "session.revertCode",
          "session.restore",
          ...(history
            ? ["history.prompt", "history.list", "history.attachments"]
            : []),
        ].sort(),
      );
      assertEquals(
        rpc.policy("history.prompt")?.kind,
        history ? "read" : undefined,
      );
      if (history) {
        assertEquals(
          await rpc.dispatch("history.prompt", {
            sessionID: "tstv1-one",
            messageID: "prompt-one",
          }),
          entry,
        );
      }
    } finally {
      f.inbox.close();
      await f.db.close();
    }
  });
}

test("the shipped registry inventory matches all feature conformance rows and every method declares recovery", async () => {
  const f = await composition(true);
  const harness = {
    ...f.registry.context.harness,
    core: {
      ...f.registry.context.harness.core,
      snapshotMessages: () => {
        throw new Error("Inventory does not read history");
      },
    },
    capabilities: Object.fromEntries([
      "prompt",
      "sessionActions",
      "sessionArchive",
      "sessionQueue",
      "shell",
      "shell.terminate",
      "commands",
      "history",
      "files",
      "agents",
      "models",
      "resources",
      "usage",
      "source",
      "permissions",
      "questions",
      "forms",
      "revert",
      "revertCode",
      "restore",
      "digests",
      "catalogs",
      "projectEdit",
      "providers",
      "externalTools",
    ].map((
      name,
    ) => [name, name === "history" ? { entry: () => undefined } : {}])),
  } as unknown as Harness;
  const rpc = new RpcRegistry(harness, f.db), index = new IndexStore();
  const outbox = new Core.PromptLedger(rpc, index);
  Core.registerStorageReconciliation(rpc, outbox.storageEvidence);
  registerStorageUsage(rpc, {
    store: f.db,
    instances: InstanceRegistry.standalone(harness),
  });
  const approvals = new PermissionFeature(
    new PermissionStore(f.db),
    index,
    harness.capabilities.permissions!,
  );
  f.inbox.register(rpc);
  registerCatalogs(
    rpc,
    harness,
    createCatalogCodecs(),
    cfg().digest.publishrows,
  );
  Core.registerPrefs(rpc, harness, f.prefs);
  Core.registerLayout(rpc, f.prefs, navigation(f.inbox));
  Core.registerFrecency(rpc, harness, f.frecency);
  approvals.register(rpc);
  for (
    const register of [
      Core.registerSessions,
      Core.registerSessionActions,
      Core.registerSessionQueue,
      Core.registerPrompt,
      Core.registerShell,
      Core.registerCommands,
      Core.registerHistory,
      Core.registerFiles,
      Core.registerAgents,
      Core.registerModels,
      Core.registerUsage,
      Core.registerSource,
      Core.registerResources,
      Core.registerPermissions,
      Core.registerQuestions,
      Core.registerForms,
      Core.registerRevert,
      registerDigests,
      registerProjectEdit,
      registerProviders,
    ]
  ) register(rpc, harness);
  registerSavedBranches(rpc, harness, new SavedBranches(f.db));
  const terminalRoot = await fixture();
  const terminals = await TerminalHost.start({
    statePath: terminalRoot,
    dataDir: terminalRoot,
    environment: {},
    signal: new AbortController().signal,
  });
  registerTerminals(rpc, terminals);
  const imageRoots = new ImageRoots({
    templates: ["{checkouts}"],
    home: terminalRoot,
    identity: {
      topology: () => undefined,
      topologies: () => [],
      availability: () => undefined,
    },
  });
  const localFiles = new Core.LocalFiles({
    home: terminalRoot,
    deny: [],
    roots: imageRoots,
  });
  const images = cfg().images;
  const localFilesSource = Core.registerLocalFiles(
    rpc,
    localFiles,
    new InlineImages({
      files: localFiles,
      limits: images,
      concurrency: images.concurrency,
      directory: async (id, signal) =>
        (await rpc.context.sessionDirectories([id], signal))[id],
    }),
    {
      roots: imageRoots,
      grants: new ImageRootGrantsStore(f.db),
    },
  );
  registerTaskImages(rpc);
  registerRag(rpc, undefined);
  const targets = new TargetsFeature(new ComputeTargetsStore(f.db));
  targets.register(rpc);
  const plugins = new PluginFeature({
    statePath: terminalRoot,
    rpc,
    index,
    inbox: f.inbox,
    ledger: outbox,
  });
  const peerMessaging = new PeerMessagingFeature({
    rpc,
    index,
    ledger: outbox,
  });
  const rows = [
    "storage.reconcile",
    "session.peer.send",
    "session.peer.status",
    "storage.usage",
    "tasks.create",
    "tasks.createSession",
    "tasks.promote",
    "tasks.open",
    "tasks.destination",
    "tasks.select",
    "tasks.rename",
    "tasks.reorder",
    "tasks.close",
    "tasks.addSession",
    "tasks.moveSession",
    "tasks.removeSession",
    "tasks.sessions",
    "tasks.list",
    "tasks.sessionsList",
    "session.create",
    "session.rename",
    "session.archive",
    "session.delete",
    "session.fork",
    "session.compact",
    "session.resumeQueue",
    "session.revert",
    "session.revertCode",
    "session.restore",
    "session.prompt",
    "session.outbox.enqueue",
    "session.outbox.consent",
    "session.outbox.input",
    "session.outbox.recall",
    "session.outbox.retry",
    "session.outbox.stopped",
    "session.outbox.status",
    "session.outbox.check",
    "session.shell",
    "shell.terminate",
    "session.command",
    "session.abort",
    "session.withdraw",
    "session.get",
    "session.children",
    "sessions.list",
    "sessions.identities",
    "session.messages",
    "session.part",
    "permission.reply",
    "permission.auto",
    "permission.preview",
    "permission.project.get",
    "permission.project.set",
    "permission.list",
    "permission.activity",
    "question.reply",
    "question.reject",
    "question.list",
    "form.list",
    "form.reply",
    "form.cancel",
    "models.list",
    "agents.list",
    "commands.list",
    "resources.list",
    "find.files",
    "usage.get",
    "source.get",
    "history.list",
    "history.prompt",
    "history.messages",
    "history.attachments",
    "images.list",
    "savedBranches.list",
    "savedBranches.summary",
    "savedBranches.read",
    "savedBranches.begin",
    "savedBranches.draftChunk",
    "savedBranches.capture",
    "savedBranches.delete",
    "savedBranches.cancel",
    "savedBranches.settle",
    "savedBranches.importStatus",
    "savedBranches.importBegin",
    "savedBranches.importChunk",
    "savedBranches.importFinish",
    "catalogs.watch",
    "catalogs.demand",
    "catalogs.refresh",
    "frecency.list",
    "frecency.bump",
    "prefs.get",
    "prefs.set",
    "layout.patch",
    "layout.location",
    "layout.project",
    "layout.tree",
    "navigation.default",
    "inbox.get",
    "projects.list",
    "projects.add",
    "project.settings",
    "project.update",
    "providers.list",
    "providers.tools",
    "providers.tool.refresh",
    "providers.tool.signOut",
    "providers.usage",
    "providers.watch",
    "providers.start",
    "providers.status",
    "providers.guided",
    "providers.complete",
    "providers.cancel",
    "providers.account",
    "projects.inactive",
    "projects.move",
    "projects.visit",
    "projects.scan",
    "projects.templates",
    ...programMethods,
    "execution.get",
    "signing.state",
    "programs.container.start",
    "programs.container.stop",
    "programs.container.applyTemplate",
    "programs.container.upgrade",
    "programs.container.drain",
    "programs.container.cancelDrain",
    "execution.paths.edit",
    "templates.paths.edit",
    "sessions.seen",
    "sessions.opened",
    "sessions.acknowledge",
    "sessions.acknowledgeMissing",
    "sessions.finishes",
    "digests.scope",
    "terminal.list",
    "terminal.create",
    "terminal.close",
    "file.stat",
    "file.preview",
    "file.images",
    "file.roots.grant",
    "targets.list",
    "targets.discover",
    "targets.upsert",
    "targets.remove",
    "targets.grant",
    "targets.revoke",
    "targets.fork.destroy",
    "rag.status",
    "rag.search",
    "rag.read",
    "rag.ask",
    "plugins.list",
    "plugins.setEnabled",
    "plugins.control.set",
    "plugins.panel.call",
  ];
  // These are speculative/acquisition-only, not the result of a user control.
  const background = new Set([
    "tasks.sessionsList",
    "sessions.identities",
    "prefs.get",
    "projects.list",
    "providers.usage",
    "providers.watch",
    "sessions.finishes",
    "digests.scope",
    "plugins.list",
  ]);
  const selectedOnly = new Set(["session.children", "session.messages"]);
  try {
    assertEquals(rows.length, new Set(rows).size);
    assertEquals(rpc.methods().sort(), rows.sort());
    const descriptions = createRequestMetadata();
    assertEquals(descriptions.methods().sort(), rows.sort());
    const counts: Record<string, number> = {};
    for (const method of rpc.methods()) {
      const policy = rpc.policy(method);
      assert(policy, method);
      assertEquals(typeof policy.recover, "function", method);
      assertEquals(typeof policy.receipt, "function", method);
      assertEquals(typeof policy.scope, "function", method);
      const target = { method, sessionID: "tstv1-one" };
      assertEquals(
        admissionClass(requestLane(policy, target)),
        background.has(method) || selectedOnly.has(method)
          ? "background"
          : "interactive",
        method,
      );
      assertEquals(
        admissionClass(
          requestLane(policy, { ...target, selected: "tstv1-one" }),
        ),
        background.has(method) ? "background" : "interactive",
        method,
      );
      if (method === "execution.paths.edit") {
        assertEquals(policy.kind, "local");
      }
      if (method === "tasks.moveSession") {
        // Verify the new receipt policy by name, without changing the count
        // for the existing registry inventory.
        assertEquals(policy.kind, "prepared-local", method);
      } else {
        counts[policy.kind] = (counts[policy.kind] ?? 0) + 1;
      }
      assertEquals(
        descriptions.get(method)?.kind,
        policy.kind === "local" || policy.kind === "prepared-local" ||
          policy.kind === "native"
          ? "mutation"
          : policy.kind,
        method,
      );
      if (method.startsWith("rag.")) {
        assertEquals(descriptions.get(method)?.presentation, "feature-owned");
        assertEquals(descriptions.get(method)?.privatePayload, true);
        assertEquals(policy.receipt(undefined), undefined);
      }
    }
    assertEquals(counts, {
      read: 68,
      native: 36,
      local: 52,
      "prepared-local": 14,
      lease: 3,
    });
  } finally {
    await peerMessaging.close();
    await plugins.close();
    localFilesSource.close?.();
    targets.close();
    await terminals.stop();
    approvals.close();
    outbox.close();
    f.inbox.close();
    await f.db.close();
  }
});

test("retained history RPC delegates an opaque page and rejects invalid or unsupported reads without live fallback", async () => {
  const f = await composition();
  const page = {
    sessionID: "tstv1-one",
    items: [],
    older: null,
    clock: { epoch: "archive", seq: 1 },
    from: { epoch: "archive", seq: 1 },
    version: { generation: 1, revision: 1 },
    session: {
      id: "tstv1-one",
      directory: "/p",
      projectID: "p",
      title: "Earlier",
      time: { created: 1, updated: 1 },
      archived: false,
    },
    turns: {},
    helpers: {},
    recovering: [],
    catchup: [],
  };
  const calls: unknown[] = [];
  const harness: Harness = {
    ...f.registry.context.harness,
    core: {
      ...f.registry.context.harness.core,
      snapshotMessages: (id, input, signal) => {
        calls.push([id, input, signal]);
        return Promise.resolve(page);
      },
    },
  };
  const rpc = new RpcRegistry(harness, f.db);
  Core.registerSessions(rpc, harness);
  try {
    assertEquals(
      await rpc.dispatch("history.messages", {
        sessionID: "tstv1-one",
        before: "opaque",
      }),
      page,
    );
    assertEquals(calls, [["tstv1-one", { before: "opaque" }, undefined]]);
    for (
      const params of [{ sessionID: "tstv1-one", before: "" }, {
        sessionID: "tstv1-one",
        before: "x".repeat(4097),
      }, { sessionID: "tstv1-one", limit: 999 }]
    ) {
      await assertRejects(() => rpc.dispatch("history.messages", params));
    }
    assertEquals(calls.length, 1);
    const scope = { messageIDs: ["prompt", "reply"], validate: true };
    await rpc.dispatch("history.messages", { sessionID: "tstv1-one", scope });
    assertEquals(calls[1], [
      "tstv1-one",
      { before: undefined, scope },
      undefined,
    ]);
    const single = { messageIDs: ["reply"], bodyOnly: true };
    await rpc.dispatch("history.messages", {
      sessionID: "tstv1-one",
      scope: single,
    });
    assertEquals(calls[2], [
      "tstv1-one",
      { before: undefined, scope: single },
      undefined,
    ]);
    await assertRejects(() =>
      rpc.dispatch("history.messages", {
        sessionID: "tstv1-one",
        before: "opaque",
        scope: single,
      })
    );
    for (
      const invalid of [
        { messageIDs: [""] },
        { messageIDs: "prompt" },
        {
          messageIDs: [],
          validate: "yes",
        },
        { ...single, messageIDs: ["prompt", "reply"] },
        { ...single, validate: true },
      ]
    ) {
      await assertRejects(() =>
        rpc.dispatch("history.messages", {
          sessionID: "tstv1-one",
          scope: invalid,
        })
      );
    }
    const unsupported = new RpcRegistry(f.registry.context.harness, f.db);
    Core.registerSessions(unsupported, f.registry.context.harness);
    await assertRejects(() =>
      unsupported.dispatch("history.messages", { sessionID: "tstv1-one" })
    );
    assertEquals(calls.length, 3);
  } finally {
    f.inbox.close();
    await f.db.close();
  }
});

for (
  const field of [
    "leftWidth",
    "rightWidth",
    "rightView",
    "projectLocations",
  ] as const
) {
  test(`layout ${field} preserves intent order across asynchronous fingerprinting`, async () => {
    const f = await composition();
    const held = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const laterHashed = Promise.withResolvers<void>();
    let count = 0;
    const coordinator = f.coordinator(async (canonical) => {
      const position = ++count;
      const fingerprint = await requestFingerprint(canonical);
      if (position === 1) {
        entered.resolve();
        await held.promise;
      } else laterHashed.resolve();
      return fingerprint;
    });
    await coordinator.start();
    const clientID = crypto.randomUUID(), window = coordinator.window();
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: {
        id: "layout-order",
        signal: new AbortController().signal,
        defer() {},
      },
    };
    const firstValue = field === "leftWidth"
      ? 360
      : field === "rightWidth"
      ? 480
      : "sessions";
    const lastValue = field === "leftWidth"
      ? 200
      : field === "rightWidth"
      ? 280
      : "timeline";
    const location = (sessionID: string) => ({
      sidecarId: "local",
      directory: "/p",
      sessionID,
    });
    const admit = (value: number | string) =>
      coordinator.accept("local", {
        t: "request",
        ref: {
          id: crypto.randomUUID(),
          clientID,
          key: crypto.randomUUID(),
          window: window.id,
        },
        method: field === "projectLocations"
          ? "layout.location"
          : "layout.patch",
        params: field === "projectLocations"
          ? location(`tstv1-${value}`)
          : { [field]: value },
      }, recipient);
    try {
      const first = admit(firstValue);
      await entered.promise;
      const last = admit(lastValue);
      await laterHashed.promise;
      // Another tab can read while this sender's first fingerprint is held.
      await coordinator.accept("local", {
        t: "request",
        ref: {
          id: crypto.randomUUID(),
          clientID: crypto.randomUUID(),
          key: crypto.randomUUID(),
          window: window.id,
        },
        method: "prefs.get",
        params: {},
      }, recipient);
      await coordinator.idle();
      assertEquals(
        events.filter((event) => event.t === "request.result").length >= 1,
        true,
      );
      held.resolve();
      await Promise.all([first, last]);
      await coordinator.idle();
      assertEquals(
        events.filter((event) => event.t === "request.result").length,
        3,
      );
      assertEquals(
        f.prefs.get().shellLayout[field],
        field === "projectLocations"
          ? [location(`tstv1-${lastValue}`)]
          : lastValue,
      );
    } finally {
      held.resolve();
      await coordinator.stop();
      f.inbox.close();
      await f.db.close();
    }
  });
}

test("real metadata actions settle with their writes and replay original results after coordinator restart", async () => {
  const f = await composition();
  let coordinator = f.coordinator();
  await coordinator.start();
  const window = coordinator.window(), clientID = crypto.randomUUID();
  const observations: string[] = [];
  let active:
    | { principal: string; client_id: string; intent_key: string }
    | undefined;
  const stops = [
    f.stores.tasks,
    f.stores.projects,
    f.stores.seen,
    f.stores.templates,
    f.prefs,
  ].map((store) =>
    store.listen(() => {
      if (active) observations.push(f.receipts.get(active)!.state);
    })
  );
  async function execute<M extends RpcMethod>(
    method: M,
    params: RpcParams<M>,
    projection?: (facts: import("@otk/protocol").TaskProjectionReceipt) => void,
  ): Promise<RpcResult<M>> {
    const ref = {
      id: crypto.randomUUID(),
      clientID,
      key: crypto.randomUUID(),
      window: window.id,
    };
    active = { principal: "local", client_id: clientID, intent_key: ref.key };
    const events: RequestEvent[] = [];
    const recipient = {
      send: (event: RequestEvent) => events.push(event),
      lease: { id: "socket", signal: new AbortController().signal, defer() {} },
    };
    await coordinator.accept(
      "local",
      { t: "request", ref, method, params },
      recipient,
    );
    assertEquals(events[0]?.t, "request.accepted", method);
    // Same-key retry while queued must join, not apply a second write.
    await coordinator.accept(
      "local",
      { t: "request", ref, method, params },
      recipient,
    );
    await coordinator.idle();
    const result = events.at(-1);
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify({ method, events }),
    );
    assertEquals(f.receipts.get(active)?.state, "succeeded", method);
    if (method === "frecency.bump") {
      assertEquals(
        JSON.parse(f.receipts.get(active)!.receipt_json!).time,
        f.frecency.list("/p")[0].last,
      );
    }
    if (method === "tasks.close") {
      assertEquals(JSON.parse(f.receipts.get(active)!.receipt_json!), {
        taskID: (params as { id: string }).id,
        closed: true,
      });
    }
    const original = result.outcome.result;
    if (projection) {
      assert(result.outcome.taskProjection);
      projection(result.outcome.taskProjection);
    }
    await coordinator.stop();
    coordinator = f.coordinator();
    await coordinator.start();
    events.length = 0;
    await coordinator.accept("local", {
      t: "request.resume",
      items: [{ ref: { ...ref, id: crypto.randomUUID() }, after: 0 }],
    }, recipient);
    await coordinator.idle();
    const replay = events.at(-1);
    assert(replay?.t === "request.result" && replay.outcome.ok, method);
    assertEquals(replay.outcome.result, original, method);
    if (projection) {
      assert(replay.outcome.taskProjection);
      projection(replay.outcome.taskProjection);
    }
    active = undefined;
    return original as RpcResult<M>;
  }
  try {
    f.stores.projects.add("local", "/p");
    const task = await execute("tasks.create", {
      directory: "/p",
      name: "perf",
    });
    await execute("tasks.rename", { id: task.id, name: "renamed" });
    await execute("tasks.addSession", { id: task.id, sessionID: "tstv1-one" });
    await execute("tasks.removeSession", {
      id: task.id,
      sessionID: "tstv1-one",
    });
    await execute("tasks.sessions", { id: task.id, sessions: ["tstv1-two"] });
    await execute("tasks.reorder", { directory: "/p", ids: [task.id] });
    const destination = await execute("tasks.create", {
      directory: "/p",
      name: "Destination",
    });
    let movedRevision = -1;
    const moved = await execute("tasks.moveSession", {
      id: task.id,
      sessionID: "tstv1-two",
      destination: { kind: "task", id: destination.id },
    }, ({ inbox, index }) => {
      assert(inbox.generation);
      assert(inbox.revision > 0);
      movedRevision = inbox.revision;
      assertEquals(inbox.tasks, [
        f.stores.tasks.get(task.id),
        f.stores.tasks.get(destination.id),
      ]);
      assertEquals(inbox.tasks.map(({ sessions }) => sessions), [[], [
        "tstv1-two",
      ]]);
      assert(index.revision > 0);
      assert(inbox.entityRevision >= 0);
      assertEquals(
        inbox.entities.find(({ key }) => key === "task:discovered//p")?.value,
        null,
      );
      assertEquals(
        index.families.map(({ id, hierarchy }) => [id, hierarchy.membership]),
        [
          ["tstv1-two", {
            kind: "assigned",
            rootID: "tstv1-two",
            taskID: destination.id,
            taskDirectory: "/p",
          }],
        ],
      );
    });
    assertEquals(moved?.id, destination.id);
    const closed = await execute(
      "tasks.close",
      { id: destination.id },
      ({ inbox, index }) => {
        assert(inbox.revision > movedRevision);
        assertEquals(inbox.tasks, [f.stores.tasks.get(destination.id)]);
        assertEquals(inbox.tasks[0]?.closed, true);
        assertEquals(index.families.map(({ id }) => id), ["tstv1-two"]);
      },
    );
    assertEquals(closed, null);
    await execute("projects.inactive", { directory: "/p", inactive: true });
    await execute("projects.visit", { directory: "/p", active: true });
    await execute("projects.templates", { templates: ["/p/{project}"] });
    await execute("sessions.seen", { sessionID: "tstv1-two", terminal: 0 });
    await execute("sessions.opened", { sessionID: "tstv1-two", opened: true });
    assertEquals(
      await execute("sessions.acknowledge", {
        scope: "subtree",
        sessionID: "tstv1-two",
      }),
      { sessions: [] },
    );
    assert(
      f.stores.seen.tokens().some(({ session, opened }) =>
        session === "tstv1-two" && opened
      ),
    );
    await execute("prefs.set", { key: "showCost", value: false });
    await execute("layout.patch", { rightCollapsed: false });
    await execute("layout.location", {
      sidecarId: "local",
      directory: "/p",
      sessionID: "tstv1-two",
    });
    await execute("frecency.bump", { sessionID: "tstv1-two", path: "file.ts" });
    assertEquals(f.frecency.list("/p")[0].score, 1);
    assert(observations.length > 10);
    assertEquals(new Set(observations), new Set(["succeeded"]));
    assertEquals(
      f.stores.tasks.list().map((row) => [row.id, row.sessions, row.closed]),
      [
        [task.id, [], undefined],
        [destination.id, ["tstv1-two"], true],
      ],
    );
  } finally {
    for (const stop of stops) stop();
    await coordinator.stop();
    f.inbox.close();
    await f.db.close();
  }
});
