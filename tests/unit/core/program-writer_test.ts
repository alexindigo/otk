// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import type { Harness } from "@otk/harness";
import {
  applyPathOverrides,
  containerPathKey,
  createDockerProfile,
  createMaterializedDockerProfile,
  recordedDockerProfiles,
  SHIPPED_TEMPLATE,
} from "@otk/harness-opencode-docker";
import { OperationFailure, type RequestEvent } from "@otk/protocol";
import {
  type ContainerPathOverride,
  DurableStore,
  ProgramStore,
  ProjectOrderStore,
  requestReadProjections,
  SigningStore,
  type StoreQueries,
} from "@otk/store";
import { InstanceRuntime } from "../../../core/instances.ts";
import { ProjectPrograms } from "../../../core/features/programs.ts";
import { ProjectOrder } from "../../../core/features/project-order.ts";
import { gatherProjectOrderEvidence } from "../../../core/features/project-order-admission.ts";
import { ProgramContainerRuntime } from "../../../core/features/program-container-runtime.ts";
import { SigningHolder } from "../../../core/features/signing-holder.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { readStartupPathMaterializations } from "../../../core/storage/durable-store.ts";
import { projectProgramAcks } from "../../../core/storage/program-acks.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";
import type { Commands, Config } from "./fixtures/program-writer.ts";

function reads(queries: StoreQueries) {
  return {
    programs: new ProgramStore(queries),
    order: new ProjectOrderStore(queries),
    signing: new SigningStore(queries),
    requests: requestReadProjections(queries),
  };
}

function openProfileWriter(statePath: string, config: Config) {
  return DurableStore.open<Commands, ReturnType<typeof reads>, Config>({
    statePath,
    busyms: 0,
    config,
    workerURL: new URL("./fixtures/program-writer.ts", import.meta.url),
    reads,
  });
}

function unoccupiedPodman() {
  return Promise.resolve({ code: 1, stdout: "", stderr: "" });
}

test("Docker restart scan waits for new profile path materialization", async function recordedProfileWaitsForMaterialization() {
  const home = await tempDir("profile-materialization-");
  const statePath = join(home, "state");
  const shared = join(home, "shared");
  const workspace = join(home, "workspace");
  await Deno.mkdir(shared);
  await Deno.mkdir(workspace);
  const env = { HOME: home };
  const template = { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] };
  const desired = {
    mode: "container",
    scope: { kind: "project", id: "project" },
    template: template.name,
  } as const;
  const overrides: ContainerPathOverride[] = [
    { field: "shared", path: shared, op: "add" },
  ];
  const materializing = Promise.withResolvers<string>();
  const beforeCommit = Promise.withResolvers<void>();
  const scanErrors: unknown[] = [];
  let proofReads = 0;
  const runtime: ProgramContainerRuntime = new ProgramContainerRuntime(
    template.name,
    [{
      name: template.name,
      label: template.label,
      opencode: template.opencode.version,
      network: template.network,
      mounts: template.mounts,
    }],
    undefined,
    async function createProfile({ scope }, generation, signal, paths) {
      assert(paths);
      const recipe = applyPathOverrides(
        template,
        paths.overrides,
        containerPathKey(home),
      );
      const profile = await createMaterializedDockerProfile(
        recipe,
        scope,
        generation,
        statePath,
        env,
        { signal, materialize: paths.materialize, runner: unoccupiedPodman },
      );
      signal.throwIfAborted();
      return runtime.add({
        scope,
        template: template.name,
        generation,
        instance: new InstanceRuntime(
          { id: profile.key, kind: "opencode-in-docker" },
          {} as Harness,
        ),
        lifecycle: {
          startContainer: () => Promise.resolve(),
          stopContainer: () => Promise.resolve(),
        },
      });
    },
    undefined,
    {
      reload: () => Promise.reject(new Error("Unexpected reload")),
      edit: () => Promise.reject(new Error("Unexpected edit")),
      prepare: () => Promise.reject(new Error("Unexpected prepare")),
      merge: (previous, defaults) => [...previous, ...defaults],
      project: () => undefined,
      fingerprint: () => undefined,
    },
  );
  runtime.bindPaths({
    list: (target) => owner.read.programs.paths.list(target),
    async materialize(scope, instance, values) {
      assertEquals(scope, desired.scope);
      assertEquals(values, overrides);
      materializing.resolve(instance);
      await owner.execute({
        name: "programs.paths.materialize",
        input: { scope, instance, values },
      });
    },
  });
  runtime.bind({
    publish() {},
    attach(instance) {
      instance.connectionState = "connected";
      runtime.publishStatus(instance.descriptor.id, "running");
      return Promise.resolve();
    },
  });
  function scan() {
    return recordedDockerProfiles(statePath, env, (_key, error) => {
      scanErrors.push(error);
    }, function readAcknowledgedWitnesses(keys) {
      proofReads++;
      return Promise.resolve(
        new Set(
          keys.filter((key) => owner.read.programs.paths.isMaterialized(key)),
        ),
      );
    });
  }
  const channel = new BroadcastChannel(`profile-writer-${crypto.randomUUID()}`);
  channel.onmessage = ({ data }) => {
    if (data === "before-commit") beforeCommit.resolve();
  };
  const owner = await openProfileWriter(statePath, {
    channel: channel.name,
    hold: [],
    holdBefore: "programs.paths.materialize",
  }).catch((cause) => {
    channel.close();
    throw cause;
  });
  try {
    assertEquals(await scan(), []);
    assertEquals(proofReads, 0);
    await owner.execute({
      name: "fixture.paths",
      input: { target: { scope: desired.scope }, values: overrides },
    });
    const launch = runtime.start(desired);
    void launch.catch(() => {});
    const key = await bounded(
      "profile materialization",
      Promise.race([
        beforeCommit.promise.then(() => materializing.promise),
        launch.then(() => {
          throw new Error("Profile did not materialize paths");
        }),
      ]),
    );
    assertEquals(runtime.instanceFor(desired), undefined);
    // Run the startup file scan without opening a second durable store.
    const recordedWhileHeld = (await scan()).map((profile) => profile.key);
    channel.postMessage("release");
    assertEquals(await bounded("profile launch", launch), key);
    const recorded = await scan();
    assertEquals(recorded.map((profile) => profile.key), [key]);
    assertEquals(recorded[0].templateSnapshot.shared, [shared]);
    assertEquals(
      recordedWhileHeld,
      [],
      "startup must not rediscover the profile before path materialization",
    );
    assertEquals(proofReads, 1);
    assertEquals(scanErrors, []);
    assertEquals(owner.read.programs.paths.list({ instance: key }), overrides);
    assertEquals(owner.read.programs.paths.list({ scope: desired.scope }), []);
  } finally {
    channel.postMessage("release");
    try {
      await runtime.closeAdmission();
    } finally {
      channel.close();
      await owner.close();
    }
  }
});

test("Docker restart recovers a committed profile with no path overrides", async function recordedEmptyProfileAfterLostAck() {
  const home = await tempDir("profile-lost-ack-");
  const statePath = join(home, "state");
  const workspace = join(home, "workspace");
  await Deno.mkdir(workspace);
  const env = { HOME: home };
  const template = { ...SHIPPED_TEMPLATE, mounts: [workspace], shared: [] };
  const scope = { kind: "project", id: "project" } as const;
  const legacy = await createDockerProfile(
    template,
    scope,
    1,
    statePath,
    env,
    unoccupiedPodman,
  );
  const channel = new BroadcastChannel(`profile-writer-${crypto.randomUUID()}`);
  const committed = Promise.withResolvers<void>();
  channel.onmessage = ({ data }) => {
    if (data === "committed") committed.resolve();
  };
  const config = {
    channel: channel.name,
    hold: ["programs.paths.materialize"],
  };
  let key = "";
  function invalid(_key: string, error: unknown): never {
    throw error;
  }
  try {
    const owner = await openProfileWriter(statePath, config);
    try {
      const launch = createMaterializedDockerProfile(
        template,
        scope,
        2,
        statePath,
        env,
        {
          signal: new AbortController().signal,
          runner: unoccupiedPodman,
          async materialize(instance) {
            key = instance;
            await owner.execute({
              name: "programs.paths.materialize",
              input: { scope, instance, values: [] },
            });
          },
        },
      );
      void launch.catch(() => {});
      await bounded(
        "empty handover committed, ack held",
        Promise.race([
          committed.promise,
          launch.then(() => {
            throw new Error("Profile did not materialize paths");
          }),
        ]),
      );
      assertEquals(owner.read.programs.paths.isMaterialized(key), false);
      owner.terminate();
      await assertRejects(() => launch);
    } finally {
      await owner.close();
    }
    // The old reader sees only the truly finalized legacy record.
    const before = await recordedDockerProfiles(statePath, env, invalid);
    assertEquals(before.map(({ key }) => key), [legacy.key]);
    const nextDefaults: ContainerPathOverride[] = [
      { field: "readonly", path: workspace, op: "add" },
    ];
    const next = await openProfileWriter(statePath, { ...config, hold: [] });
    try {
      await next.execute({
        name: "fixture.paths",
        input: { target: { scope }, values: nextDefaults },
      });
    } finally {
      await next.close();
    }
    const found = await recordedDockerProfiles(
      statePath,
      env,
      invalid,
      (keys) => readStartupPathMaterializations(statePath, 0, keys),
    );
    assertEquals(found.map(({ key }) => key), [legacy.key, key]);
    // Finalization made startup proof unnecessary on the following restart.
    const finalized = await recordedDockerProfiles(statePath, env, invalid);
    assertEquals(
      finalized.map(({ key }) => key).sort(),
      [legacy.key, key].sort(),
    );
    const verify = await openProfileWriter(statePath, { ...config, hold: [] });
    try {
      const paths = verify.read.programs.paths;
      assertEquals(paths.isMaterialized(key), true);
      assertEquals(paths.list({ instance: key }), []);
      assertEquals(paths.list({ scope }), nextDefaults);
    } finally {
      await verify.close();
    }
  } finally {
    channel.close();
  }
});

test("program RPC effects, receipts and subscriber frames share the writer acknowledgement", async function programAcknowledgedWrite() {
  const statePath = await tempDir("program-writer-");
  const channel = new BroadcastChannel(`program-writer-${crypto.randomUUID()}`);
  let committed = Promise.withResolvers<void>();
  channel.onmessage = () => committed.resolve();
  let apply: ReturnType<typeof projectProgramAcks>;
  const owner = await DurableStore.open<
    Commands,
    ReturnType<typeof reads>,
    Config
  >({
    statePath,
    busyms: 0,
    config: {
      channel: channel.name,
      hold: [
        "programs.create",
        "programs.assign",
        "programs.delete",
        "programs.auto",
        "programs.reconcile",
        "execution.paths.edit",
        "programs.paths.materialize",
        "fixture.rank",
      ],
    },
    workerURL: new URL("./fixtures/program-writer.ts", import.meta.url),
    reads(queries) {
      const result = reads(queries);
      apply = projectProgramAcks(result.programs, result.order, result.signing);
      return result;
    },
    apply(publication) {
      switch (publication.name) {
        case "execution.set":
        case "execution.paths.edit":
        case "programs.create":
        case "programs.rename":
        case "programs.move":
        case "programs.assign":
        case "programs.auto":
        case "programs.delete":
        case "programs.reconcile":
        case "programs.unassign":
        case "programs.container":
          return apply(publication);
        case "fixture.rank":
          return apply({ value: publication.value.programChanges });
      }
      return undefined;
    },
  });
  const receipts = new DurableStorageRequests(
    new DurableRequestRepository({
      read: owner.read,
      execute(command, lane) {
        switch (command.name) {
          case "execution.set":
          case "execution.paths.edit":
          case "programs.create":
          case "programs.rename":
          case "programs.move":
          case "programs.assign":
          case "programs.auto":
          case "programs.delete":
          case "programs.container":
          case "requests.admit":
          case "requests.transition":
          case "requests.window":
          case "requests.sweep":
            // This fixture implements only the checked subset; the repository's
            // generic result preserves each command name/input correlation.
            return owner.execute(command, lane) as never;
          default:
            throw new Error(`Unexpected command ${command.name}`);
        }
      },
    }),
  );
  const rpc = new RpcRegistry({} as Harness, undefined);
  const requests = new RequestCoordinator({
    registry: rpc,
    receipts,
    policy: cfg().requests,
  });
  const { order, programs, signing } = owner.read;
  const user = "user";
  const clientID = crypto.randomUUID();
  const sequence: string[] = [];
  async function submit(method: string, params: unknown) {
    const ref = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID,
      window: requests.window().id,
    };
    const events: RequestEvent[] = [];
    await requests.accept(user, { t: "request", method, ref, params }, {
      send(event) {
        events.push(event);
        if (event.t === "request.result") sequence.push("result");
      },
      lease: {
        id: "fixture",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    return {
      events,
      key: { principal: user, client_id: clientID, intent_key: ref.key },
    };
  }
  try {
    const { value: { project, other, holder } } = await owner.execute({
      name: "fixture.seed",
      input: undefined,
    });
    assertEquals(
      new SigningHolder(signing, () => Promise.resolve([])).id,
      holder,
    );
    assertEquals(signing.acceptsPeers(), true);
    assertEquals(signing.peers().map(({ id, address }) => ({ id, address })), [{
      id: "peer-id",
      address: "localhost:12345",
    }]);
    assertEquals(signing.sources().map(({ id }) => id), ["agent"]);
    assertEquals(signing.key("fp")?.publicKey, new Uint8Array([1, 2, 3]));
    assertEquals(signing.policy({ kind: "project", id: project })?.allowed, [{
      holderID: holder,
      fingerprint: "fp",
    }]);
    assertThrows(() => signing.setAcceptsPeers(false), Error, "durable worker");
    assertThrows(
      () => programs.create(user, "Forbidden"),
      Error,
      "durable worker",
    );
    const projectTarget = { scope: { kind: "project", id: project } } as const;
    const retiredTarget = { scope: { kind: "project", id: other } } as const;
    const defaultTarget = { scope: { kind: "other", id: "other" } } as const;
    const fixtureInstance = new InstanceRuntime(
      { id: "path-profile", kind: "opencode-in-docker" },
      {} as Harness,
    );
    const instanceTarget = { instance: fixtureInstance.descriptor.id };
    assertThrows(
      () => programs.paths.replace(defaultTarget, []),
      Error,
      "durable worker",
    );
    assertThrows(
      () => programs.paths.materialize(defaultTarget.scope, "other", []),
      Error,
      "durable worker",
    );
    const templates = [{
      name: "box",
      label: "Box",
      opencode: "opencode",
      network: "host" as const,
      mounts: [],
    }];
    let reloaded = 0;
    const runtime: ProgramContainerRuntime = new ProgramContainerRuntime(
      "box",
      templates,
      undefined,
      async function createPathProfile(
        { scope, template },
        generation,
        _signal,
        paths,
      ) {
        assert(paths);
        await paths.materialize(instanceTarget.instance);
        return runtime.add({
          scope,
          template,
          generation,
          instance: fixtureInstance,
          lifecycle: {
            startContainer: () => Promise.resolve(),
            stopContainer: () => Promise.resolve(),
          },
        });
      },
      undefined,
      {
        reload() {
          reloaded++;
          return Promise.resolve(templates);
        },
        edit: () => Promise.reject(new Error("No external edit in this test")),
        prepare(_template, _previous, { field, add }) {
          if (add?.includes("/invalid")) {
            return Promise.reject(
              new OperationFailure("rejected", "invalid-path", undefined, {
                reason: "Fixture rejects the path",
              }),
            );
          }
          return Promise.resolve(
            (add ?? []).map((path) => ({ field, path, op: "add" })),
          );
        },
        merge: (previous, defaults) => [...previous, ...defaults],
        project: (_template, values) =>
          values.map(({ field, path }) => ({
            field,
            path,
            source: "instance-add",
          })),
        fingerprint: (_template, values) => JSON.stringify(values),
      },
    );
    runtime.bind({
      publish() {},
      attach(instance) {
        instance.connectionState = "connected";
        runtime.publishStatus(instance.descriptor.id, "running");
        return Promise.resolve();
      },
    });
    let checkoutOwner: string | undefined = "owner";
    const ranks = new ProjectOrder(order, {
      topology: () => undefined,
      retired: () => false,
    });
    const feature = new ProjectPrograms(
      programs,
      order,
      { owner: (path) => path === "/checkout" ? checkoutOwner : undefined },
      runtime,
      undefined,
      undefined,
      undefined,
      (command) => owner.execute(command),
    );
    try {
      feature.register(
        rpc,
        () => user,
        () => ranks.revision,
        () => ranks.frame(user),
      );
      feature.frame(user);
      feature.listen(() => sequence.push("frame"));
      await requests.start();
      const made = await submit("programs.create", {
        name: "First",
        projects: [project],
      });
      await bounded(
        "committed program awaiting acknowledgement",
        committed.promise,
      );
      using disk = new DatabaseSync(join(statePath, "otk.db"), {
        readOnly: true,
      });
      const actual = reads({
        get: (sql, ...args) => disk.prepare(sql).get(...args),
        all: (sql, ...args) => disk.prepare(sql).all(...args),
      });
      const [{ id }] = actual.programs.list(user);
      assertEquals(actual.programs.members(user).get(project), id);
      assertEquals(
        actual.requests.get(made.key)?.receipt_kind,
        "program-created",
      );
      assertEquals(programs.list(user), []);
      assertEquals(receipts.get(made.key)?.state, "running");
      assertEquals(feature.frame(user).programs, []);
      assertEquals(sequence, []);

      channel.postMessage("release");
      await requests.idle();
      const result = made.events.at(-1);
      assert(result?.t === "request.result" && result.outcome.ok);
      assertEquals(result.outcome.result, {
        id,
        revision: feature.frame(user).revision,
        projection: { programs: feature.frame(user) },
      });
      assertEquals(feature.frame(user).members[project], {
        program: id,
        by: "user",
      });
      assertEquals(sequence, ["frame", "result"]);
      assertEquals(receipts.get(made.key)?.state, "succeeded");

      const rename = await submit("programs.rename", { id, name: "Renamed" });
      await requests.idle();
      assertEquals(feature.frame(user).programs[0]?.name, "Renamed");
      assertEquals(receipts.get(rename.key)?.receipt_kind, "program-changed");
      const before = [...sequence];
      await assertRejects(() =>
        owner.execute({
          name: "programs.rename",
          input: {
            key: rename.key,
            expectedSeq: 1,
            id,
            name: "Must roll back",
          },
        })
      );
      assertEquals(actual.programs.list(user)[0]?.name, "Renamed");
      assertEquals(sequence, before);

      const set = await submit("execution.set", {
        scope: { kind: "project", id: project },
        mode: "container",
        template: "box",
      });
      await requests.idle();
      assertEquals(receipts.get(set.key)?.state, "succeeded");
      assertEquals(
        programs.policies.execution({ kind: "project", id: project }),
        { mode: "container", template: "box" },
      );
      const invalid = await submit("execution.set", {
        scope: { kind: "project", id: "retired" },
        mode: "host",
      });
      await requests.idle();
      const rejection = invalid.events.at(-1);
      assert(rejection?.t === "request.result" && !rejection.outcome.ok);
      assertEquals(rejection.outcome.error.code, "request.params");

      const second = await submit("programs.create", { name: "Second" });
      await requests.idle();
      assertEquals(receipts.get(second.key)?.state, "succeeded");
      const secondID = feature.frame(user).programs[1].id;
      const move = await submit("programs.move", { id: secondID, before: id });
      await requests.idle();
      assertEquals(receipts.get(move.key)?.state, "succeeded");
      assertEquals(feature.frame(user).programs.map((row) => row.id), [
        secondID,
        id,
      ]);

      const legacy = await submit("programs.container", {
        program: "other",
        container: true,
        template: "box",
      });
      await requests.idle();
      assertEquals(receipts.get(legacy.key)?.state, "succeeded");
      assertEquals(feature.frame(user).containerSettings?.setting, {
        program: "other",
        container: true,
        template: "box",
      });

      const values: readonly ContainerPathOverride[] = [
        { field: "shared", path: "/acknowledged", op: "add" },
      ];
      sequence.length = 0;
      const refused = await submit("execution.paths.edit", {
        ...defaultTarget,
        field: "shared",
        add: ["/invalid"],
      });
      await requests.idle();
      const refusedResult = refused.events.at(-1);
      assert(
        refusedResult?.t === "request.result" && !refusedResult.outcome.ok,
      );
      assertEquals(actual.programs.paths.list(defaultTarget), []);
      assertEquals(reloaded, 0);
      assertEquals(sequence, ["result"]);

      sequence.length = 0;
      committed = Promise.withResolvers();
      const edit = await submit("execution.paths.edit", {
        ...defaultTarget,
        field: "shared",
        add: values.map(({ path }) => path),
      });
      await bounded("paths and receipt committed, ack held", committed.promise);
      assertEquals(actual.programs.paths.list(defaultTarget), values);
      assertEquals(actual.requests.get(edit.key)?.state, "succeeded");
      assertEquals(
        actual.requests.get(edit.key)?.receipt_kind,
        "program-changed",
      );
      assertEquals(receipts.get(edit.key)?.state, "waiting");
      assertEquals(runtime.pathOverrides(defaultTarget), []);
      assertEquals(reloaded, 0);
      assertEquals(sequence, []);
      channel.postMessage("release");
      await requests.idle();
      assertEquals(runtime.pathOverrides(defaultTarget), values);
      assertEquals(reloaded, 1);
      assertEquals(sequence, ["frame", "result"]);
      const pathResult = edit.events.at(-1);
      assert(pathResult?.t === "request.result" && pathResult.outcome.ok);
      assertEquals(pathResult.outcome.result, {
        revision: feature.frame(user).revision,
      });

      const beforeRollback = actual.requests.get(edit.key);
      assert(beforeRollback);
      await assertRejects(() =>
        owner.execute({
          name: "execution.paths.edit",
          input: {
            key: edit.key,
            expectedSeq: 1,
            target: defaultTarget,
            values: [],
          },
        })
      );
      await assertRejects(
        () =>
          owner.execute({
            name: "execution.paths.edit",
            input: {
              key: edit.key,
              expectedSeq: beforeRollback.seq,
              target: { scope: { kind: "project", id: "unknown" } },
              values,
            },
          }),
        Error,
        "Unknown project",
      );
      assertEquals(actual.programs.paths.list(defaultTarget), values);
      assertEquals(
        actual.programs.paths.list({
          scope: { kind: "project", id: "unknown" },
        }),
        [],
      );
      assertEquals(actual.requests.get(edit.key), beforeRollback);
      assertEquals(sequence, ["frame", "result"]);

      await assertRejects(() =>
        owner.execute({
          name: "programs.paths.materialize",
          input: {
            scope: defaultTarget.scope,
            ...instanceTarget,
            values: [...values, ...values],
          },
        })
      );
      assertEquals(actual.programs.paths.list(defaultTarget), values);
      assertEquals(actual.programs.paths.list(instanceTarget), []);
      assertEquals(
        actual.programs.paths.isMaterialized(instanceTarget.instance),
        false,
      );

      committed = Promise.withResolvers();
      const launch = runtime.start({
        mode: "container",
        scope: defaultTarget.scope,
        template: "box",
      });
      void launch.catch(() => {});
      await bounded("materialized paths, ack held", committed.promise);
      assertEquals(actual.programs.paths.list(defaultTarget), []);
      assertEquals(actual.programs.paths.list(instanceTarget), values);
      assertEquals(runtime.pathOverrides(defaultTarget), values);
      assertEquals(runtime.pathOverrides(instanceTarget), []);
      assert(!runtime.knows(instanceTarget.instance));
      const afterMaterialize = runtime.serializePathWrite(
        function readAfterMaterialize() {
          assert(runtime.knows(instanceTarget.instance));
          assertEquals(runtime.pathOverrides(defaultTarget), []);
          assertEquals(runtime.pathOverrides(instanceTarget), values);
          return Promise.resolve();
        },
      );
      void afterMaterialize.catch(() => {});
      channel.postMessage("release");
      assertEquals(await launch, instanceTarget.instance);
      await afterMaterialize;

      // Rank, membership and the terminal receipt are in SQLite together, but
      // neither serving frame has advanced while the worker ack is held.
      const beforeAssign = ranks.frame(user);
      ranks.listen(() => sequence.push("order"));
      sequence.length = 0;
      committed = Promise.withResolvers();
      const assigned = await submit("programs.assign", {
        project,
        program: secondID,
        after: other,
      });
      await bounded("assign committed, ack held", committed.promise);
      assertEquals(actual.order.list(user).map(({ id }) => id), [
        other,
        project,
      ]);
      assertEquals(actual.programs.members(user).get(project), secondID);
      assertEquals(actual.requests.get(assigned.key)?.state, "succeeded");
      assertEquals(receipts.get(assigned.key)?.state, "running");
      assertEquals(ranks.frame(user), beforeAssign);
      assertEquals(feature.frame(user).members[project]?.program, id);
      assertEquals(sequence, []);
      channel.postMessage("release");
      await requests.idle();
      assertEquals(sequence, ["order", "frame", "result"]);
      assertEquals(receipts.get(assigned.key)?.state, "succeeded");
      const assignResult = assigned.events.at(-1);
      assert(assignResult?.t === "request.result" && assignResult.outcome.ok);
      assertEquals(assignResult.outcome.result, {
        revision: feature.frame(user).revision,
        orderRevision: ranks.revision,
        projection: { programs: feature.frame(user), order: ranks.frame(user) },
      });
      sequence.length = 0;
      // A stale receipt fence fires after both writes, not before the move.
      await assertRejects(() =>
        owner.execute({
          name: "programs.assign",
          input: {
            key: assigned.key,
            expectedSeq: 1,
            project,
            program: id,
            before: other,
            owners: [],
          },
        })
      );
      assertEquals(sequence, []);
      assertEquals(actual.order.list(user).map(({ id }) => id), [
        other,
        project,
      ]);
      assertEquals(actual.programs.members(user).get(project), secondID);

      committed = Promise.withResolvers();
      const auto = await submit("programs.auto", { value: true });
      await bounded("auto committed, ack held", committed.promise);
      assertEquals(actual.programs.auto(user), true);
      assertEquals(actual.requests.get(auto.key)?.state, "succeeded");
      assertEquals(feature.frame(user).auto, false);
      assertEquals(receipts.get(auto.key)?.state, "running");
      assertEquals(sequence, []);
      channel.postMessage("release");
      await requests.idle();
      assertEquals(sequence, ["frame", "result"]);
      assertEquals(receipts.get(auto.key)?.state, "succeeded");
      assertEquals(actual.programs.list(user).some((row) => row.owner), false);
      // Unassign rechecks captured owner evidence in the writer.
      checkoutOwner = "stale-owner";
      await feature.unassign(user, project);
      assertEquals(actual.programs.members(user).has(project), false);
      assertEquals(actual.programs.list(user).some((row) => row.owner), false);
      checkoutOwner = "owner";
      sequence.length = 0;
      committed = Promise.withResolvers();
      const reconciled = feature.identityChanged(user);
      await bounded("reconcile committed, ack held", committed.promise);
      const automatic = actual.programs.list(user).find((row) => row.owner);
      assert(automatic);
      assertEquals(feature.frame(user).members[project], undefined);
      assertEquals(sequence, []);
      channel.postMessage("release");
      await reconciled;
      assertEquals(sequence, ["frame"]);
      assertEquals(feature.frame(user).members[project], {
        program: automatic.id,
        by: "auto",
      });
      checkoutOwner = undefined;
      await feature.identityChanged(user);
      assertEquals(feature.frame(user).members[project], undefined);
      assertEquals(
        actual.programs.list(user).find((row) => row.owner),
        automatic,
      );
      assertEquals(sequence, ["frame", "frame"]);

      await submit("programs.assign", { project, program: secondID });
      await requests.idle();
      const programScope = { kind: "program", id: secondID } as const;
      await owner.execute({
        name: "fixture.policy",
        input: { id: secondID, holder },
      });
      signing.listen(() => sequence.push("signing"));
      sequence.length = 0;
      await assertRejects(() =>
        owner.execute({
          name: "programs.delete",
          input: {
            key: assigned.key,
            expectedSeq: 1,
            id: secondID,
            owners: [],
          },
        })
      );
      assertEquals(actual.programs.members(user).get(project), secondID);
      assert(actual.signing.policy(programScope));
      assertEquals(actual.programs.policies.execution(programScope), {
        mode: "host",
      });
      assertEquals(sequence, []);
      committed = Promise.withResolvers();
      const deleted = await submit("programs.delete", { id: secondID });
      await bounded("delete committed, ack held", committed.promise);
      assertEquals(actual.programs.hasActive(user, secondID), false);
      assertEquals(actual.programs.members(user).has(project), false);
      assertEquals(actual.signing.policy(programScope), undefined);
      assertEquals(actual.programs.policies.execution(programScope), undefined);
      assertEquals(actual.requests.get(deleted.key)?.state, "succeeded");
      assertEquals(receipts.get(deleted.key)?.state, "running");
      assert(programs.hasActive(user, secondID));
      assert(signing.policy(programScope));
      assertEquals(sequence, []);
      channel.postMessage("release");
      await requests.idle();
      assertEquals(sequence, ["frame", "signing", "result"]);
      assertEquals(receipts.get(deleted.key)?.state, "succeeded");
      assertEquals(feature.frame(user).members[project], undefined);

      await submit("programs.assign", { project: other, program: id });
      await requests.idle();
      const topology = gatherProjectOrderEvidence({
        topology: (leafDirectory) => ({
          canonicalRoot: "/checkout",
          leafDirectory,
          repoID: "repo",
        }),
        retired: () => false,
      }, ["/checkout", "/other"]);
      let evidence = topology.next();
      while (!evidence.done) evidence = topology.next();
      sequence.length = 0;
      committed = Promise.withResolvers();
      const rankJoin = owner.execute({
        name: "fixture.rank",
        input: {
          user,
          replay: false,
          directories: [],
          revised: ["/other"],
          evidence: evidence.value,
        },
      });
      await bounded(
        "rank and retirement committed, ack held",
        committed.promise,
      );
      assertEquals(actual.order.root(user, other), undefined);
      assertEquals(actual.programs.members(user).has(other), false);
      assertEquals(actual.programs.paths.list(retiredTarget), []);
      assertEquals(actual.programs.paths.list(projectTarget), [
        { field: "shared", path: "/kept", op: "add" },
      ]);
      assertEquals(runtime.pathOverrides(retiredTarget), [
        { field: "shared", path: "/retired", op: "add" },
      ]);
      assertEquals(order.root(user, other), "/other");
      assertEquals(feature.frame(user).members[other]?.program, id);
      assertEquals(sequence, []);
      channel.postMessage("release");
      const { value: merge } = await rankJoin;
      assertEquals(merge.execution, [{
        retired: other,
        survivor: project,
        kept: { mode: "container", template: "box" },
        discarded: { mode: "inherit" },
        pathsConflict: true,
      }]);
      assertEquals(runtime.pathOverrides(retiredTarget), []);
      assertEquals(feature.frame(user).members[other], undefined);
      assertEquals(feature.frame(user).members[project], undefined);
      assertEquals(sequence, ["order", "frame"]);
    } finally {
      feature.close();
      ranks.close();
    }
  } finally {
    channel.postMessage("release");
    await requests.stop();
    try {
      await owner.close();
    } finally {
      channel.close();
    }
  }
});
