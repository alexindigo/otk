// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  ComputeTargetSummary,
  TargetGrantInput,
  TargetPresetView,
  TargetProviderDescriptor,
  TargetsFrame,
  TargetUpsertInput,
} from "@otk/protocol";
import {
  buildUpsertInput,
  createTargets,
  draftFromTarget,
  emptyTargetDraft,
  targetScopeChoices,
} from "../targets.ts";

const providerA: TargetProviderDescriptor = {
  kind: "fake-alpha",
  label: "Alpha VM",
  description: "Test static VM provider",
  modes: ["static"],
  fields: [
    {
      key: "endpoint",
      title: "Endpoint",
      type: "string",
      required: true,
      default: "local://session",
      options: [
        { value: "local://session", label: "Session" },
        { value: "local://system", label: "System" },
      ],
    },
    {
      key: "name",
      title: "Machine name",
      type: "string",
      required: true,
    },
    {
      key: "workspace",
      title: "Workspace",
      type: "string",
      required: true,
    },
    {
      key: "port",
      title: "Port",
      type: "integer",
      minimum: 1,
      maximum: 65535,
    },
  ],
  supportedCapabilities: {
    lifecycle: { start: true, stop: true },
    snapshots: { list: true, create: true, revert: true, delete: true },
  },
};

const providerB: TargetProviderDescriptor = {
  kind: "fake-beta",
  label: "Beta Pool",
  description: "Test cloud pool provider",
  modes: ["static", "pool"],
  fields: [
    {
      key: "region",
      title: "Region",
      type: "string",
      required: true,
      default: "sfo3",
    },
    {
      key: "tokenRef",
      title: "Token ref",
      type: "string",
      required: true,
    },
  ],
  supportedCapabilities: {
    lifecycle: { start: true },
  },
};

function machinePreset(id: string): TargetPresetView {
  return {
    id,
    label: `${id} VM`,
    detail: "stopped",
    mode: "static",
    config: {
      endpoint: "local://system",
      name: id,
      workspace: "/home/tester/work",
      port: 2222,
    },
    capabilities: { lifecycle: { start: true }, snapshots: { list: true } },
  };
}

function configuredPreset(preset: TargetPresetView): ComputeTargetSummary {
  return {
    ...preset,
    provider: providerA.kind,
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

Deno.test("target presets omit configured IDs and a compact add is create-only even across a conflicting save", async () => {
  const configured = machinePreset("existing");
  const available = machinePreset("available");
  const next = machinePreset("next");
  const frame: TargetsFrame = {
    t: "targets",
    revision: 1,
    providers: [providerB, providerA],
    targets: [configuredPreset(configured)],
    grants: [],
  };
  const reply = Promise.withResolvers<{
    provider: string;
    presets: readonly TargetPresetView[];
  }>();
  const upserts: TargetUpsertInput[] = [];
  const conflict = new Error("Target already exists");
  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
    discover: () => reply.promise,
    upsert(input) {
      upserts.push(input);
      if (upserts.length === 1) return Promise.reject(conflict);
      owner.receive({
        ...frame,
        revision: upserts.length,
        targets: [
          ...frame.targets,
          configuredPreset({ ...available, id: input.id }),
        ],
      });
      return Promise.resolve({ revision: upserts.length });
    },
  });
  owner.receive(frame);
  owner.selectProvider(providerA.kind);
  assertEquals(owner.settings?.discovering, true);
  reply.resolve({
    provider: providerA.kind,
    presets: [configured, available, next],
  });
  await reply.promise;
  assertEquals(owner.settings?.selectedPresetID, available.id);
  assertEquals(owner.settings?.presetOptions.map((option) => option.value), [
    available.id,
    next.id,
  ]);
  owner.selectPreset(configured.id);
  assertEquals(owner.settings?.draft.id, available.id);
  assertEquals(owner.settings?.showFields, false);
  owner.customize();
  assertEquals(owner.settings?.showFields, true);
  assertEquals(owner.settings?.fieldValues, available.config);
  assertEquals(owner.settings?.draft.capabilities.snapshotsList, true);
  owner.selectPreset(available.id);
  assertEquals(owner.settings?.draft.custom, false);
  await assertRejects(() => owner.save(), Error, conflict.message);
  assertEquals(upserts[0].createOnly, true);
  assertEquals(owner.settings?.selectedPresetID, available.id);
  assertEquals(owner.settings?.saving, false);
  assertEquals(await owner.save(), true);
  assertEquals(upserts[1].createOnly, true);
  assertEquals(owner.settings?.draft.provider, providerA.kind);
  assertEquals(owner.settings?.selectedPresetID, next.id);
  assertEquals(owner.settings?.presetOptions.map((option) => option.value), [
    next.id,
  ]);

  owner.customize();
  owner.editDraft({ id: "manual" });
  assertEquals(await owner.save(), true);
  assertEquals(upserts[2].createOnly, undefined);
  owner.stop();
});

Deno.test("target discovery is lazy, aborts outdated reads, and ignores their replies", async () => {
  const calls: Array<{
    provider: string;
    signal?: AbortSignal;
    reply: PromiseWithResolvers<{
      provider: string;
      presets: readonly TargetPresetView[];
    }>;
  }> = [];
  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
    discover(provider, signal) {
      const reply = Promise.withResolvers<{
        provider: string;
        presets: readonly TargetPresetView[];
      }>();
      calls.push({ provider, signal, reply });
      return reply.promise;
    },
  });
  const frame: TargetsFrame = {
    t: "targets",
    revision: 1,
    targets: [],
    grants: [],
  };
  owner.receive(frame);
  owner.refreshDiscovery();
  assertEquals(calls.length, 0);
  owner.receive({ ...frame, revision: 2, providers: [providerA, providerB] });
  assertEquals(calls[0].provider, providerA.kind);
  owner.selectProvider(providerB.kind);
  assert(calls[0].signal?.aborted);
  assertEquals(calls[1].provider, providerB.kind);
  calls[0].reply.resolve({
    provider: providerA.kind,
    presets: [machinePreset("old")],
  });
  await calls[0].reply.promise;
  assertEquals(owner.settings?.discovering, true);
  assertEquals(owner.settings?.draft.id, "");
  owner.receive({ t: "welcome" } as unknown as TargetsFrame);
  assert(calls[1].signal?.aborted);
  owner.receive({ ...frame, providers: [providerA, providerB] });
  assertEquals(calls[2].provider, providerB.kind);
  calls[1].reply.resolve({
    provider: providerB.kind,
    presets: [machinePreset("stale")],
  });
  await calls[1].reply.promise;
  assertEquals(owner.settings?.draft.id, "");
  assertEquals(owner.settings?.presetOptions, []);
  calls[2].reply.reject(new Error("Provider unavailable"));
  await assertRejects(() => calls[2].reply.promise);
  assertEquals(owner.settings?.discoveryFailed, true);
  assertEquals(owner.settings?.discovering, false);
  assertEquals(owner.settings?.showFields, true);
  owner.refreshDiscovery();
  assertEquals(calls[3].provider, providerB.kind);
  owner.stop();
  assert(calls[3].signal?.aborted);
  calls[3].reply.resolve({
    provider: providerB.kind,
    presets: [machinePreset("disposed")],
  });
  await calls[3].reply.promise;
  assertEquals(owner.settings?.presetOptions, []);
});

Deno.test("compact preset validation opens the manual fields and retains the preset draft", async () => {
  const preset = { ...machinePreset("incomplete"), config: {} };
  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
    discover: (provider) => Promise.resolve({ provider, presets: [preset] }),
  });
  owner.receive({
    t: "targets",
    revision: 1,
    providers: [providerA],
    targets: [],
    grants: [],
  });
  owner.refreshDiscovery();
  await Promise.resolve();
  assertEquals(owner.settings?.showFields, false);
  assertEquals(await owner.save(), false);
  assertEquals(owner.settings?.showFields, true);
  assertEquals(owner.settings?.draft.id, preset.id);
  assertEquals(owner.settings?.draft.custom, true);
  assert(owner.settings?.fieldIssues.name);
  owner.stop();
});

Deno.test("createTargets drives form state dynamically from provider descriptors, handles grants, and resets on welcome", async () => {
  const upserts: TargetUpsertInput[] = [];
  const grants: TargetGrantInput[] = [];
  const revokes: TargetGrantInput[] = [];
  const removed: string[] = [];
  let storedTargets: ComputeTargetSummary[] = [];

  const owner = createTargets({
    connected: () => true,
    scopes: () => targetScopeChoices([{ id: "prog-1", name: "Main" }]),
    upsert(input) {
      upserts.push(input);
      const nextSummary: ComputeTargetSummary = {
        id: input.id,
        label: input.label,
        provider: input.provider,
        mode: input.mode ?? "static",
        config: input.config,
        capabilities: input.capabilities ?? {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      };
      storedTargets = [
        ...storedTargets.filter((t) => t.id !== input.id),
        nextSummary,
      ];
      owner.receive({
        t: "targets",
        revision: 1 + upserts.length,
        providers: [providerA, providerB],
        targets: storedTargets,
        grants: [],
      });
      return Promise.resolve({ revision: 1 + upserts.length });
    },
    grant(input) {
      grants.push(input);
      owner.receive({
        t: "targets",
        revision: 20,
        providers: [providerA, providerB],
        targets: storedTargets,
        grants: [{ ...input, grantedAt: 2 }],
      });
      return Promise.resolve({ revision: 20 });
    },
    revoke(input) {
      revokes.push(input);
      owner.receive({
        t: "targets",
        revision: 21,
        providers: [providerA, providerB],
        targets: storedTargets,
        grants: [],
      });
      return Promise.resolve({ revision: 21 });
    },
    remove(input) {
      removed.push(input.id);
      storedTargets = storedTargets.filter((t) => t.id !== input.id);
      owner.receive({
        t: "targets",
        revision: 22,
        providers: [providerA, providerB],
        targets: storedTargets,
        grants: [],
      });
      return Promise.resolve({ revision: 22 });
    },
  });

  const initial: TargetsFrame = {
    t: "targets",
    revision: 1,
    providers: [providerA, providerB],
    targets: [],
    grants: [],
  };
  owner.receive(initial);
  assertEquals(owner.settings?.targets, []);
  assertEquals(owner.settings?.draft.provider, "fake-alpha");
  assertEquals(owner.settings?.fieldValues.endpoint, "local://session");
  assertEquals(owner.settings?.modeOptions, [
    { value: "static", label: "Static target" },
  ]);

  // Switch provider before saving updates fields, defaults, modes, and supported capabilities.
  owner.selectProvider("fake-beta");
  assertEquals(owner.settings?.draft.provider, "fake-beta");
  assertEquals(owner.settings?.fieldValues.region, "sfo3");
  assertEquals(owner.settings?.modeOptions.length, 2);
  assertEquals(
    owner.settings?.capabilityControls.map((c) => c.key),
    ["lifecycle.start"],
  );

  // Switch back to providerA and test validation blocks missing required fields.
  owner.selectProvider("fake-alpha");
  owner.editDraft({ id: "box-1", label: "Alpha Box" });
  assertEquals(await owner.save(), false);
  assertEquals(owner.settings?.draft.attempted, true);
  assertEquals(Boolean(owner.settings?.fieldIssues.name), true);

  owner.setFieldText("name", "alpha-vm");
  owner.setFieldText("workspace", "/home/tester/work");
  owner.setFieldText("port", "2222");
  owner.setCapability("snapshots.list", true);
  assertEquals(await owner.save(), true);
  assertEquals(upserts.length, 1);
  assertEquals(upserts[0].provider, "fake-alpha");
  assertEquals(upserts[0].config, {
    endpoint: "local://session",
    name: "alpha-vm",
    workspace: "/home/tester/work",
    port: 2222,
  });
  assertEquals(upserts[0].capabilities, {
    lifecycle: { start: true, stop: false },
    snapshots: { list: true, create: false, revert: false, delete: false },
  });
  assertEquals(owner.settings?.targets.length, 1);
  assertEquals(owner.settings?.targets[0].providerLabel, "Alpha VM");
  assertEquals(
    owner.settings?.targets[0].capabilitiesLabel,
    "start, snapshots (list)",
  );
  assertEquals(owner.settings?.draft, emptyTargetDraft(providerA));

  // Editing rejects provider changes and preserves individual snapshot flags on label-only edit.
  owner.startEdit("box-1");
  assertEquals(owner.settings?.draft.editingID, "box-1");
  owner.selectProvider("fake-beta");
  assertEquals(owner.settings?.draft.provider, "fake-alpha");
  owner.editDraft({ label: "Alpha Box Renamed" });
  assertEquals(await owner.save(), true);
  assertEquals(upserts.length, 2);
  assertEquals(upserts[1].label, "Alpha Box Renamed");
  assertEquals(upserts[1].capabilities?.snapshots, {
    list: true,
    create: false,
    revert: false,
    delete: false,
  });

  // Grants & revoke.
  const scope = { kind: "program", id: "prog-1" } as const;
  assertEquals(await owner.setGrant(scope, "box-1", true), true);
  assertEquals(grants.length, 1);
  assertEquals(
    owner.settings?.targets[0].grants.find((g) => g.key === "program:prog-1")
      ?.checked,
    true,
  );

  // Older revisions are ignored.
  owner.receive(initial);
  assertEquals(owner.settings?.targets.length, 1);

  assertEquals(await owner.setGrant(scope, "box-1", false), true);
  assertEquals(revokes.length, 1);

  assertEquals(await owner.remove("box-1"), true);
  assertEquals(removed, ["box-1"]);

  // Welcome resets frame cleanly.
  owner.receive({ t: "welcome" } as unknown as TargetsFrame);
  assertEquals(owner.settings, undefined);

  owner.stop();
});

Deno.test("draftFromTarget and buildUpsertInput preserve every snapshot capability flag independently (PR #528 Major 4944908417)", () => {
  const stored: ComputeTargetSummary = {
    id: "snap-narrow",
    label: "Narrow Snapshots",
    provider: "fake-alpha",
    mode: "static",
    config: {
      endpoint: "local://system",
      name: "vm-narrow",
      workspace: "/srv/work",
    },
    capabilities: {
      lifecycle: { start: true },
      snapshots: { list: true, create: true },
    },
    revision: 3,
    createdAt: 10,
    updatedAt: 20,
  };

  const draft = draftFromTarget(stored, providerA);
  assertEquals(draft.capabilities, {
    lifecycleStart: true,
    lifecycleStop: false,
    snapshotsList: true,
    snapshotsCreate: true,
    snapshotsRevert: false,
    snapshotsDelete: false,
  });

  // Label-only edit must NEVER grant revert or delete!
  const upsert = buildUpsertInput(
    { ...draft, label: "Narrow Snapshots Edited" },
    providerA,
  );
  assertEquals(upsert.label, "Narrow Snapshots Edited");
  assertEquals(upsert.capabilities, {
    lifecycle: { start: true, stop: false },
    snapshots: { list: true, create: true, revert: false, delete: false },
  });
});

Deno.test("createTargets projects active forks with pool/provider/scope labels and dispatches destroyFork", async () => {
  const destroyed: string[] = [];
  const owner = createTargets({
    connected: () => true,
    scopes: () => targetScopeChoices([{ id: "prog-1", name: "Main" }]),
    destroyFork(input) {
      destroyed.push(input.id);
      owner.receive({
        t: "targets",
        revision: 2,
        providers: [providerB],
        targets: [{
          id: "pool-1",
          label: "Cloud Pool",
          provider: "fake-beta",
          mode: "pool",
          config: { region: "sfo3", tokenRef: "DO_TOKEN" },
          capabilities: {},
          revision: 1,
          createdAt: 100,
          updatedAt: 100,
        }],
        grants: [],
        forks: [],
      });
      return Promise.resolve({ revision: 2 });
    },
  });

  owner.receive({
    t: "targets",
    revision: 1,
    providers: [providerB],
    targets: [{
      id: "pool-1",
      label: "Cloud Pool",
      provider: "fake-beta",
      mode: "pool",
      config: { region: "sfo3", tokenRef: "DO_TOKEN" },
      capabilities: {},
      revision: 1,
      createdAt: 100,
      updatedAt: 100,
    }],
    grants: [],
    forks: [{
      id: "f-a1b2c3d4e5f6",
      poolID: "pool-1",
      provider: "fake-beta",
      state: "ready",
      ownerScope: { kind: "program", id: "prog-1" },
      label: "Feature Fork",
      ttlExpiresAt: 500_000,
      createdAt: 100,
      updatedAt: 100,
    }],
  });

  assertEquals(owner.settings?.forks.length, 1);
  const fork = owner.settings!.forks[0];
  assertEquals(fork.id, "f-a1b2c3d4e5f6");
  assertEquals(fork.poolLabel, "Cloud Pool");
  assertEquals(fork.providerLabel, "Beta Pool");
  assertEquals(fork.ownerLabel, "Program: Main");
  assertEquals(fork.ttlExpiresAt, 500_000);
  assertEquals(fork.destroying, false);

  const ok = await owner.destroyFork("f-a1b2c3d4e5f6");
  assertEquals(ok, true);
  assertEquals(destroyed, ["f-a1b2c3d4e5f6"]);
  assertEquals(owner.settings?.forks, []);

  owner.stop();
});

Deno.test("createTargets evaluates mode-conditional when clauses for static vs pool fields", () => {
  const hybridProvider: TargetProviderDescriptor = {
    kind: "fake-hybrid",
    label: "Hybrid Provider",
    modes: ["static", "pool"],
    fields: [
      {
        key: "domain",
        title: "VM domain",
        type: "string",
        required: true,
        when: [{ key: "mode", op: "eq", value: "static" }],
      },
      {
        key: "baseDomain",
        title: "Base VM domain",
        type: "string",
        required: true,
        when: [{ key: "mode", op: "eq", value: "pool" }],
      },
      {
        key: "workspace",
        title: "Guest workspace",
        type: "string",
        required: true,
      },
    ],
    supportedCapabilities: {},
  };

  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
  });
  owner.receive({
    t: "targets",
    revision: 1,
    providers: [hybridProvider],
    targets: [],
    grants: [],
  });

  assertEquals(
    owner.settings?.fields.map((f) => f.key),
    ["domain", "workspace"],
  );
  owner.editDraft({ mode: "pool" });
  assertEquals(
    owner.settings?.fields.map((f) => f.key),
    ["baseDomain", "workspace"],
  );
  owner.setFieldText("baseDomain", "arch-base");
  owner.setFieldText("workspace", "/home/tester/work");
  const upsert = buildUpsertInput(owner.settings!.draft, hybridProvider);
  assertEquals(upsert.mode, "pool");
  assertEquals(upsert.config, {
    baseDomain: "arch-base",
    workspace: "/home/tester/work",
  });

  owner.stop();
});
