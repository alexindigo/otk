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
  effectiveTargetFieldDrafts,
  effectiveTargetFields,
  emptyTargetDraft,
  targetPresetResourceKey,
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

Deno.test("target preset identity deduplicates serials without coupling to a provider kind", () => {
  const key = targetPresetResourceKey("adb-device", "static", {
    serial: " A ",
  });
  assertEquals(
    key,
    targetPresetResourceKey("adb-device", "static", {
      serial: "A",
      adbHost: "127.0.0.1",
      adbPort: 5037,
    }),
  );
  assert(
    key !== targetPresetResourceKey("adb-device", "static", { serial: "B" }),
  );
  assert(
    key !==
      targetPresetResourceKey("adb-device", "static", {
        serial: "A",
        adbPort: 5038,
      }),
  );
  assertEquals(
    targetPresetResourceKey("generic-device", "static", { serial: "A" }),
    "generic-device:static:server=127.0.0.1:5037:serial=A",
  );
});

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

Deno.test("editing a digitalocean pool with redacted apiTokenRef bumps maxInstances without requiring secret re-entry", async () => {
  const digitalOceanDescriptor: TargetProviderDescriptor = {
    kind: "digitalocean",
    label: "DigitalOcean VPS",
    modes: ["static", "pool"],
    fields: [
      {
        key: "apiTokenRef",
        title: "DigitalOcean API token secret ref",
        type: "string",
        required: true,
        secret: true,
        placeholder: "env:DIGITALOCEAN_ACCESS_TOKEN",
      },
      {
        key: "image",
        title: "Image slug or snapshot ID",
        type: "string",
        required: true,
        when: [{ key: "mode", op: "eq", value: "pool" }],
      },
      {
        key: "region",
        title: "Region",
        type: "string",
        required: true,
        when: [{ key: "mode", op: "eq", value: "pool" }],
      },
      {
        key: "sshKeyIds",
        title: "DO SSH key IDs / fingerprints",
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
      {
        key: "maxInstances",
        title: "Max concurrent droplets",
        type: "integer",
        minimum: 1,
        maximum: 32,
        default: 4,
        when: [{ key: "mode", op: "eq", value: "pool" }],
      },
      {
        key: "maxTtlHours",
        title: "Max droplet TTL (hours)",
        type: "number",
        minimum: 0.25,
        maximum: 168,
        default: 4,
        when: [{ key: "mode", op: "eq", value: "pool" }],
      },
    ],
    supportedCapabilities: {
      lifecycle: { start: true, stop: true },
      snapshots: { list: true, create: true, revert: false, delete: true },
    },
  };

  // Unit-test the pure helpers directly.
  const createFields = effectiveTargetFields(digitalOceanDescriptor, false);
  const editFields = effectiveTargetFields(digitalOceanDescriptor, true);
  assertEquals(
    createFields.find((f) => f.key === "apiTokenRef")?.type === "string" &&
      (createFields.find((f) => f.key === "apiTokenRef") as {
        required?: boolean;
      }).required,
    true,
  );
  const editSecretField = editFields.find((f) => f.key === "apiTokenRef");
  assertEquals(
    editSecretField?.type === "string" && editSecretField.required,
    false,
  );
  assertEquals(
    editSecretField?.type === "string" && editSecretField.placeholder,
    "Leave blank to keep existing value",
  );
  const normalizedDrafts = effectiveTargetFieldDrafts(
    editFields,
    { apiTokenRef: { value: "   ", touched: true }, region: { value: "sfo3" } },
    true,
  );
  assertEquals(normalizedDrafts.apiTokenRef?.value, undefined);
  assertEquals(normalizedDrafts.region?.value, "sfo3");

  const upserts: TargetUpsertInput[] = [];
  let wireTargets: ComputeTargetSummary[] = [{
    id: "do-pool",
    label: "DigitalOcean Pool",
    provider: "digitalocean",
    mode: "pool",
    // Wire publicConfig redacts apiTokenRef!
    config: {
      image: "ubuntu-24-04-x64",
      region: "sfo3",
      sshKeyIds: "12345678",
      workspace: "/home/tester/work",
      maxInstances: 8,
      maxTtlHours: 4,
    },
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 100,
    updatedAt: 100,
  }];

  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
    upsert(input) {
      upserts.push(input);
      const { apiTokenRef: _redacted, ...publicCfg } = input.config;
      wireTargets = [
        ...wireTargets.filter((t) => t.id !== input.id),
        {
          id: input.id,
          label: input.label,
          provider: input.provider,
          mode: input.mode ?? "static",
          config: publicCfg,
          capabilities: input.capabilities ?? {},
          revision: 1 + upserts.length,
          createdAt: 100,
          updatedAt: 100 + upserts.length,
        },
      ];
      owner.receive({
        t: "targets",
        revision: 1 + upserts.length,
        providers: [digitalOceanDescriptor],
        targets: wireTargets,
        grants: [],
      });
      return Promise.resolve({ revision: 1 + upserts.length });
    },
  });

  owner.receive({
    t: "targets",
    revision: 1,
    providers: [digitalOceanDescriptor],
    targets: wireTargets,
    grants: [],
  });

  // 1. Creating a brand-new DigitalOcean pool STILL requires apiTokenRef.
  owner.editDraft({ id: "do-new", label: "New DO Pool", mode: "pool" });
  owner.setFieldText("image", "ubuntu-24-04-x64");
  owner.setFieldText("region", "nyc1");
  owner.setFieldText("sshKeyIds", "99999");
  owner.setFieldText("workspace", "/home/tester/work");
  assertEquals(await owner.save(), false);
  assertEquals(Boolean(owner.settings?.fieldIssues.apiTokenRef), true);
  assertEquals(upserts.length, 0);

  // 2. Editing existing pool populates pool fields (maxInstances/maxTtlHours) and saves 8 -> 16 with blank apiTokenRef.
  owner.startEdit("do-pool");
  assertEquals(owner.settings?.draft.editingID, "do-pool");
  assertEquals(owner.settings?.draft.mode, "pool");
  assertEquals(owner.settings?.fieldValues.maxInstances, 8);
  assertEquals(owner.settings?.fieldValues.maxTtlHours, 4);
  assertEquals(owner.settings?.fieldValues.apiTokenRef, undefined);
  assertEquals(owner.settings?.fieldIssues, {});

  owner.setFieldText("maxInstances", "16");
  assertEquals(await owner.save(), true);
  assertEquals(upserts.length, 1);
  assertEquals(upserts[0].id, "do-pool");
  assertEquals(upserts[0].mode, "pool");
  assertEquals(upserts[0].config.maxInstances, 16);
  assertEquals(upserts[0].config.maxTtlHours, 4);
  assertEquals("apiTokenRef" in upserts[0].config, false);

  // 3. Typing whitespace then clearing apiTokenRef on edit still preserves existing secret,
  //    while clearing a non-secret required field (region) still blocks save.
  owner.startEdit("do-pool");
  assertEquals(owner.settings?.fieldValues.maxInstances, 16);
  owner.setFieldText("apiTokenRef", "   ");
  owner.setFieldText("region", "");
  assertEquals(await owner.save(), false);
  assertEquals(Boolean(owner.settings?.fieldIssues.region), true);
  assertEquals(owner.settings?.fieldIssues.apiTokenRef, undefined);

  // 4. Restoring region and providing an explicit replacement apiTokenRef sends the new secret ref.
  owner.setFieldText("region", "sfo3");
  owner.setFieldText("apiTokenRef", "file:do-prod");
  assertEquals(await owner.save(), true);
  assertEquals(upserts.length, 2);
  assertEquals(upserts[1].config.apiTokenRef, "file:do-prod");
  assertEquals(upserts[1].config.maxInstances, 16);

  owner.stop();
});

Deno.test("targetPresetResourceKey derives canonical resource identities and deduplicates presets while exposing selectedPresetDetail", async () => {
  assertEquals(
    targetPresetResourceKey("proxmox-lxc", "static", {
      managementHost: "agora.home",
      node: "Agora",
      ctid: 201,
    }),
    "proxmox-lxc:static:mgmt=ssh:agora.home:22:node=agora:ctid=201",
  );
  assert(
    targetPresetResourceKey("proxmox-lxc", "static", {
      managementHost: "agora-a.home",
      node: "pve",
      ctid: 201,
    }) !==
      targetPresetResourceKey("proxmox-lxc", "static", {
        managementHost: "agora-b.home",
        node: "pve",
        ctid: 201,
      }),
  );
  assertEquals(
    targetPresetResourceKey("proxmox-lxc", "pool", {
      apiUrl: "https://agora.home:8006/",
      node: "agora",
      templateCtid: 9000,
    }),
    "proxmox-lxc:pool:mgmt=api:https://agora.home:8006:node=agora:templateCtid=9000",
  );
  assertEquals(
    targetPresetResourceKey("ssh-target", "static", {
      host: "10.4.10.165",
    }),
    "ssh-target:static:host=10.4.10.165:port=22",
  );
  assertEquals(
    targetPresetResourceKey("ssh-target", "static", {
      host: "10.4.10.165",
      port: 22,
    }),
    "ssh-target:static:host=10.4.10.165:port=22",
  );
  assertEquals(
    targetPresetResourceKey("libvirt-local", "static", {
      uri: "qemu:///session",
      domain: "arch-niri",
    }),
    "libvirt-local:static:hv=local:uri=qemu:///session:domain=arch-niri",
  );
  assert(
    targetPresetResourceKey("libvirt-local", "static", {
      uri: "qemu:///session",
      domain: "arch-niri",
    }) !==
      targetPresetResourceKey("libvirt-local", "static", {
        hypervisorHost: "ark.home",
        hypervisorSshUser: "user",
        uri: "qemu:///session",
        domain: "arch-niri",
      }),
  );
  assertEquals(
    targetPresetResourceKey("libvirt-local", "pool", {
      uri: "qemu:///session",
      baseDomain: "/home/user/vms/base",
    }),
    "libvirt-local:pool:hv=local:uri=qemu:///session:baseDomain=/home/user/vms/base",
  );
  assert(
    targetPresetResourceKey("libvirt-local", "pool", {
      uri: "qemu:///session",
      baseDomain: "/home/user/vms/base",
    }) !==
      targetPresetResourceKey("libvirt-local", "pool", {
        hypervisorHost: "ark.home",
        hypervisorPort: 2222,
        hypervisorSshUser: "user",
        uri: "qemu:///session",
        baseDomain: "/home/user/vms/base",
      }),
  );
  assertEquals(
    targetPresetResourceKey("fake-alpha", "static", { name: "box" }),
    undefined,
  );

  const sshDescriptor: TargetProviderDescriptor = {
    kind: "ssh-target",
    label: "SSH Host / LAN VM",
    modes: ["static"],
    fields: [
      { key: "host", title: "Host", type: "string", required: true },
      { key: "workspace", title: "Workspace", type: "string", required: true },
    ],
    supportedCapabilities: {},
  };

  let discoverCount = 0;
  let failNextDiscover = false;
  let currentPresets: TargetPresetView[] = [
    {
      id: "already-host-by-new-id",
      label: "existing-vm (VM 810)",
      detail: "running - l26 - 10.4.10.160 - agora",
      mode: "static",
      config: { host: "10.4.10.160", workspace: "/home/tester/work" },
      capabilities: {},
    },
    {
      id: "windows-test-815",
      label: "windows-test (VM 815)",
      detail: "running - win11 - 10.4.10.165 - agora",
      mode: "static",
      config: { host: "10.4.10.165", workspace: "C:/Users/tester/work" },
      capabilities: {},
    },
  ];

  const owner = createTargets({
    connected: () => true,
    scopes: () => [],
    discover(provider) {
      discoverCount++;
      if (failNextDiscover) {
        failNextDiscover = false;
        return Promise.reject(new Error("Agora unreachable"));
      }
      return Promise.resolve({ provider, presets: currentPresets });
    },
  });

  owner.receive({
    t: "targets",
    revision: 1,
    providers: [sshDescriptor],
    targets: [
      {
        id: "my-custom-id-for-810",
        label: "Existing VM 810",
        provider: "ssh-target",
        mode: "static",
        config: {
          host: "10.4.10.160",
          port: 22,
          workspace: "/home/tester/work",
        },
        capabilities: {},
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    grants: [],
  });

  owner.refreshDiscovery();
  await Promise.resolve();
  await Promise.resolve();

  // Deduplicated by host:port even though IDs differ!
  assertEquals(discoverCount, 1);
  assertEquals(owner.settings?.presetOptions.map((o) => o.value), [
    "windows-test-815",
  ]);
  assertEquals(owner.settings?.selectedPresetID, "windows-test-815");
  assertEquals(
    owner.settings?.selectedPresetDetail,
    "running - win11 - 10.4.10.165 - agora",
  );
  assertEquals(owner.settings?.showFields, false);

  // Failed refresh preserves the selected preset draft instead of clearing it.
  failNextDiscover = true;
  owner.refreshDiscovery();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(discoverCount, 2);
  assertEquals(owner.settings?.discoveryFailed, true);
  assertEquals(owner.settings?.draft.id, "windows-test-815");
  assertEquals(owner.settings?.draft.label, "windows-test (VM 815)");
  assertEquals(owner.settings?.fieldValues.host, "10.4.10.165");

  // Successful refresh re-queries provider and switches selection cleanly if previous preset disappears.
  currentPresets = [
    {
      id: "linux-build-820",
      label: "linux-build (VM 820)",
      detail: "running - l26 - 10.4.10.166 - agora",
      mode: "static",
      config: { host: "10.4.10.166", workspace: "/home/tester/work" },
      capabilities: {},
    },
  ];
  owner.refreshDiscovery();
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(discoverCount, 3);
  assertEquals(owner.settings?.selectedPresetID, "linux-build-820");
  assertEquals(
    owner.settings?.selectedPresetDetail,
    "running - l26 - 10.4.10.166 - agora",
  );

  owner.stop();
});
