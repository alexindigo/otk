// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { TargetError, type TargetRecord } from "@otk/target-contract";
import {
  decodeRemotePosixScript,
  KnownHostsStore,
  type SshSpawner,
} from "@otk/target-ssh-core";
import { createDigitalOceanProvider, formatDoForkTags } from "../mod.ts";
import { formatVolumeName } from "../config.ts";
import type { DigitalOceanFetch, DigitalOceanSnapshot } from "../do-api.ts";
import { isPublishedVolumeSnapshot } from "../volume.ts";

const SOURCE = "ca810c87-5542-47b2-ba2a-461e15eb04c7";
const SAVED = "effa15ae-c5dc-4ba8-8cf8-64ebfaf23d85";
const VOLUME = "5803e14a-db67-43cf-b1a7-ce402c3cc9a1";
const INSTANCE = "f-abc123";
const INSTALL = "test-install";
const TAGS = formatDoForkTags(INSTANCE, INSTALL);
const pool: TargetRecord = {
  id: "cloud",
  label: "Cloud",
  provider: "digitalocean",
  mode: "pool",
  config: {
    apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
    image: "ubuntu-24-04-x64",
    region: "sfo3",
    sshKeyIds: "1234",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/test",
  },
  capabilities: {},
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
};
const request = {
  instanceID: INSTANCE,
  installID: INSTALL,
  ttlExpiresAt: 1234,
};
const source: DigitalOceanSnapshot = {
  id: SOURCE,
  name: "work-template-2",
  resource_type: "volume",
  regions: ["sfo2"],
  min_disk_size: 90,
  size_gigabytes: 15,
  created_at: "2026-12-21T00:00:00Z",
};
const saved: DigitalOceanSnapshot = {
  ...source,
  id: SAVED,
  name: "save",
  resource_id: VOLUME,
  tags: ["otk-target"],
};

function stream(text: string) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

function fixture(stateDir: string) {
  const calls: string[] = [];
  const bodies: Record<string, unknown> = {};
  const scripts: string[] = [];
  let clockSkew = 0;
  const state = {
    volume: false,
    region: "sfo2",
    droplet: false,
    powerOnPolls: 0,
    pendingReadinessProbes: 0,
    attached: false,
    snapshotCreated: false,
    publication: [undefined] as Array<DigitalOceanSnapshot | undefined>,
    loseVolumeResponse: false,
    rejectDroplet: false,
    loseDropletResponse: false,
    rejectMount: false,
    holdMount: undefined as (() => Promise<void>) | undefined,
    rejectUnmount: false,
    failUnmount: undefined as Error | "disconnect" | "timeout" | undefined,
    rejectSnapshot: false,
    abortSnapshot: undefined as AbortController | undefined,
    snapshots: [source],
  };
  const droplet = {
    id: 42,
    name: "otk-f-abc123",
    tags: TAGS,
    status: "active",
    networks: { v4: [{ type: "public", ip_address: "192.0.2.42" }] },
  };
  const getVolume = () => ({
    id: VOLUME,
    name: "otk-vol-f-abc123",
    region: { slug: state.region },
    droplet_ids: state.attached ? [42] : [],
    tags: TAGS,
  });
  const absent = () => new Response(null, { status: 404 });
  const success = () => new Response(null, { status: 204 });

  const fetchFn: DigitalOceanFetch = (input, options) => {
    return Promise.resolve(respond(input, options));
  };
  function respond(
    input: string | URL | Request,
    options?: RequestInit,
  ): Response {
    const method = options?.method ?? "GET";
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/v2/, "");
    const call = `${method} ${path}`;
    calls.push(call);
    if (options?.body) bodies[call] = JSON.parse(String(options.body));
    switch (call) {
      case `GET /snapshots/${SOURCE}`:
        return Response.json({ snapshot: source });
      case `GET /snapshots/${SAVED}`: {
        if (!state.snapshotCreated) return absent();
        const snapshot = state.publication.length > 0
          ? state.publication.shift()
          : saved;
        return snapshot ? Response.json({ snapshot }) : absent();
      }
      case "GET /snapshots":
        assertEquals(url.searchParams.get("resource_type"), "volume");
        return Response.json({ snapshots: state.snapshots });
      case "GET /volumes":
        return Response.json({
          volumes: state.volume
            ? [getVolume(), {
              ...getVolume(),
              id: "unowned",
              tags: formatDoForkTags("f-other", "other-install"),
            }]
            : [],
        });
      case "GET /droplets":
        return Response.json({ droplets: state.droplet ? [droplet] : [] });
      case "POST /volumes":
        state.volume = true;
        state.region = (bodies[call] as { region: string }).region;
        if (state.loseVolumeResponse) throw new Error("response lost");
        return Response.json({ volume: getVolume() });
      case "POST /droplets":
        if (state.rejectDroplet) return new Response(null, { status: 422 });
        state.droplet = true;
        state.attached = true;
        if (state.loseDropletResponse) throw new Error("response lost");
        return Response.json({ droplet });
      case "GET /droplets/42":
        if (!state.droplet) return absent();
        if (state.powerOnPolls > 0) {
          state.powerOnPolls--;
          return Response.json({ droplet: { ...droplet, status: "off" } });
        }
        return Response.json({ droplet });
      case "POST /droplets/42/actions":
        return Response.json({ action: { id: 8, status: "in-progress" } });
      case "GET /snapshots/123":
        return absent();
      case `GET /volumes/${VOLUME}`:
        return state.volume ? Response.json({ volume: getVolume() }) : absent();
      case `POST /volumes/${VOLUME}/actions`:
        return Response.json({
          action: { id: 7, status: "in-progress", type: "detach" },
        });
      case `GET /volumes/${VOLUME}/actions/7`:
        state.attached = false;
        return Response.json({
          action: { id: 7, status: "completed", type: "detach" },
        });
      case "DELETE /droplets/42":
        assert(!state.attached);
        state.droplet = false;
        return success();
      case `DELETE /volumes/${VOLUME}`:
        assert(!state.droplet && !state.attached);
        state.volume = false;
        return success();
      case `POST /volumes/${VOLUME}/snapshots`:
        if (state.rejectSnapshot) return new Response(null, { status: 422 });
        state.snapshotCreated = true;
        state.abortSnapshot?.abort();
        return Response.json({ snapshot: saved });
      case `DELETE /snapshots/${SAVED}`:
        state.snapshotCreated = false;
        return success();
      default:
        throw new Error(`Unexpected request ${call}`);
    }
  }

  const ssh: SshSpawner = (args) => {
    assert(args.some((arg) => arg.startsWith("UserKnownHostsFile=")));
    assert(args.includes("StrictHostKeyChecking=yes"));
    const script = decodeRemotePosixScript(args.at(-1) ?? "") ?? "";
    const nonce = /otk_nonce='([a-f0-9]+)'/.exec(script)?.[1];
    scripts.push(script);
    const command = script.includes("defaults,noatime")
      ? "mount"
      : script.includes("as_root sync")
      ? "unmount"
      : "readiness";
    calls.push(`ssh ${command}`);
    const unmountFailure = command === "unmount"
      ? state.failUnmount
      : undefined;
    if (unmountFailure instanceof Error) throw unmountFailure;
    if (unmountFailure === "timeout") clockSkew += 60_000;
    const disconnected = unmountFailure === "disconnect";
    const code = (
        (command === "mount" && state.rejectMount) ||
        (command === "unmount" && state.rejectUnmount) ||
        (command === "readiness" && state.pendingReadinessProbes > 0)
      )
      ? 1
      : 0;
    if (command === "readiness" && state.pendingReadinessProbes > 0) {
      state.pendingReadinessProbes--;
    }
    const hold = command === "mount" ? state.holdMount : undefined;
    if (hold) state.holdMount = undefined;
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: stream(""),
      stderr: stream(
        disconnected ? "Connection reset" : `\nOTK-EXIT:${nonce}:${code}:\n`,
      ),
      status: hold
        ? hold().then(() => ({ code }))
        : Promise.resolve({ code: disconnected ? 255 : code }),
      kill() {},
    };
  };
  const provider = createDigitalOceanProvider({
    ssh,
    fetchFn,
    clock: () => Date.now() + clockSkew,
    knownHostsStore: new KnownHostsStore(stateDir),
    resolveSecret: () => Promise.resolve("fake-token"),
    sleep: (_ms, signal) => {
      signal?.throwIfAborted();
      return Promise.resolve();
    },
    maxApiRetries: 0,
  });
  return { provider, calls, bodies, state, scripts };
}

async function withFixture(
  run: (value: ReturnType<typeof fixture>) => Promise<void>,
) {
  const stateDir = await Deno.makeTempDir({ prefix: "otk-volume-test-" });
  try {
    await run(fixture(stateDir));
  } finally {
    await Deno.remove(stateDir, { recursive: true });
  }
}

async function forkWithVolume(
  provider: ReturnType<typeof fixture>["provider"],
): Promise<TargetRecord> {
  const fork = await provider.pool.fork(pool, {
    ...request,
    overrides: { volumeSnapshot: SOURCE },
  });
  return { ...pool, id: INSTANCE, mode: "static", config: fork.config };
}

Deno.test("DigitalOcean clones a workspace snapshot in its region, mounts the exact ext4 UUID, and verifies both resources deleted", async () => {
  await withFixture(async ({ provider, calls, bodies, state, scripts }) => {
    const checkpoints: Array<[string, Record<string, unknown>]> = [];
    const fork = await provider.pool.fork(pool, {
      ...request,
      overrides: {
        volumeSnapshot: SOURCE,
        volumeSizeGb: "10",
        mount: "/mnt/task data",
      },
      recordDestroyMeta: (ref, meta) => checkpoints.push([ref, { ...meta }]),
    });
    assertEquals(formatVolumeName("F".repeat(100)).length, 64);
    assertEquals(formatVolumeName("F.task_1"), "otk-vol-f-task-1");
    assertEquals(bodies["POST /volumes"], {
      name: "otk-vol-f-abc123",
      region: "sfo2",
      size_gigabytes: 90,
      snapshot_id: SOURCE,
      tags: TAGS,
    });
    const dropletRequest = bodies["POST /droplets"] as Record<string, unknown>;
    assertEquals(dropletRequest.region, "sfo2");
    assertEquals(dropletRequest.volumes, [VOLUME]);
    assertEquals(checkpoints.map(([ref]) => ref), [
      `volume:${VOLUME}`,
      "42",
      "42",
    ]);
    assertEquals(checkpoints[0][1].mount, "/mnt/task data");
    assertEquals(fork.config.volumeId, VOLUME);
    assertEquals(fork.config.volumeSnapshotId, SOURCE);
    assertEquals(fork.config.mount, "/mnt/task data");
    assert(
      scripts[1].includes("/dev/disk/by-id/scsi-0DO_Volume_otk-vol-f-abc123"),
    );
    assert(scripts[1].includes("blkid -s UUID"));
    assert(scripts[1].includes('test "$(findmnt -rn -M "$mount" -o UUID)"'));
    assert(scripts[1].includes("chown"));
    calls.length = 0;
    await provider.pool.destroy(fork.destroyMeta, fork.externalRef);
    assertEquals(calls, [
      "ssh unmount",
      `GET /volumes/${VOLUME}`,
      `POST /volumes/${VOLUME}/actions`,
      `GET /volumes/${VOLUME}/actions/7`,
      "DELETE /droplets/42",
      "GET /droplets/42",
      `GET /volumes/${VOLUME}`,
      `DELETE /volumes/${VOLUME}`,
      `GET /volumes/${VOLUME}`,
    ]);
    assertEquals(state.droplet || state.volume, false);
  });
});

Deno.test("DigitalOcean rejects conflicting region before allocation and picks the newest matching prefix", async () => {
  await withFixture(async ({ provider, calls, state, bodies }) => {
    const error = await assertRejects(() =>
      provider.pool.fork(pool, {
        ...request,
        overrides: { volumeSnapshot: SOURCE, region: "sfo3" },
      }), TargetError);
    assertEquals([error.code, error.status], ["invalid_request", 400]);
    assertEquals(calls, [`GET /snapshots/${SOURCE}`]);
    state.snapshots.unshift(
      { ...source, id: "old", created_at: "2026-12-20T00:00:00Z" },
      {
        ...source,
        id: "unrelated",
        name: "other",
        created_at: "2026-12-23T00:00:00Z",
      },
    );
    await provider.pool.fork(
      {
        ...pool,
        config: {
          ...pool.config,
          volumeSnapshot: "work-template-",
          volumeSizeGb: 120,
        },
      },
      { ...request, overrides: { volumeSnapshot: "latest" } },
    );
    const volumeRequest = bodies["POST /volumes"] as Record<string, unknown>;
    assertEquals([volumeRequest.snapshot_id, volumeRequest.size_gigabytes], [
      SOURCE,
      120,
    ]);
  });
});

Deno.test("DigitalOcean rolls back fresh ext4 volumes on rejection, lost responses, and mount failure", async () => {
  for (
    const failure of [
      "loseVolumeResponse",
      "rejectDroplet",
      "loseDropletResponse",
      "rejectMount",
    ] as const
  ) {
    await withFixture(async ({ provider, calls, bodies, state }) => {
      state[failure] = true;
      await assertRejects(() =>
        provider.pool.fork(pool, {
          ...request,
          overrides: { volumeSizeGb: 30 },
        })
      );
      assertEquals(bodies["POST /volumes"], {
        name: "otk-vol-f-abc123",
        region: "sfo3",
        size_gigabytes: 30,
        filesystem_type: "ext4",
        tags: TAGS,
      });
      assertEquals(state.droplet || state.volume, false, failure);
      assertEquals(calls.slice(-2), [
        `DELETE /volumes/${VOLUME}`,
        `GET /volumes/${VOLUME}`,
      ]);
      assertEquals(
        calls.includes("DELETE /droplets/42"),
        failure === "loseDropletResponse" || failure === "rejectMount",
      );
    });
  }
});

Deno.test("DigitalOcean reaper inventory can destroy a volume left without a droplet", async () => {
  await withFixture(async ({ provider, state, calls }) => {
    state.volume = true;
    const managed = await provider.pool.listManaged!(pool, INSTALL);
    assertEquals(managed.length, 1);
    assertEquals(managed[0].instanceID, INSTANCE);
    assertEquals(managed[0].externalRef, `volume:${VOLUME}`);
    await provider.pool.destroy(managed[0].destroyMeta, managed[0].externalRef);
    assertEquals(calls.slice(-2), [
      `DELETE /volumes/${VOLUME}`,
      `GET /volumes/${VOLUME}`,
    ]);
    assertEquals(state.volume, false);
  });
});

Deno.test("DigitalOcean snapshot waits for exact publication, remounts on failure, and deletes only tagged volumes", async () => {
  await withFixture(async ({ provider, calls, bodies, state }) => {
    const target = await forkWithVolume(provider);
    state.publication.push({ ...saved, regions: [] });
    calls.length = 0;
    const snapshot = await provider.snapshots.create(target, "save");
    assertEquals(snapshot.id, SAVED);
    assertEquals(snapshot.state, "ready");
    assertEquals(bodies[`POST /volumes/${VOLUME}/snapshots`], {
      name: "save",
      tags: ["otk-target"],
    });
    assertEquals(calls.slice(2), [
      "ssh unmount",
      `POST /volumes/${VOLUME}/snapshots`,
      `GET /snapshots/${SAVED}`,
      `GET /snapshots/${SAVED}`,
      `GET /snapshots/${SAVED}`,
      "ssh mount",
    ]);
    state.rejectSnapshot = true;
    await assertRejects(
      () => provider.snapshots.create(target, "save-again"),
      TargetError,
    );
    assertEquals(calls.slice(-3), [
      "ssh unmount",
      `POST /volumes/${VOLUME}/snapshots`,
      "ssh mount",
    ]);
    state.rejectSnapshot = false;
    state.abortSnapshot = new AbortController();
    await assertRejects(() =>
      provider.snapshots.create(
        target,
        "cancelled",
        state.abortSnapshot?.signal,
      )
    );
    assertEquals(calls.slice(-3), [
      "ssh unmount",
      `POST /volumes/${VOLUME}/snapshots`,
      "ssh mount",
    ]);
    state.rejectUnmount = true;
    calls.length = 0;
    const failedUnmount = await assertRejects(
      () => provider.snapshots.create(target, "busy"),
      TargetError,
    );
    assertEquals([failedUnmount.code, failedUnmount.status], [
      "volume_unmount_failed",
      409,
    ]);
    assertEquals(calls, [
      `GET /volumes/${VOLUME}`,
      "GET /droplets/42",
      "ssh unmount",
    ]);
    state.rejectUnmount = false;
    state.rejectMount = true;
    const failedRemount = await assertRejects(
      () => provider.snapshots.create(target, "failed-remount"),
      TargetError,
    );
    assertEquals([failedRemount.code, failedRemount.status], [
      "volume_mount_failed",
      502,
    ]);
    state.rejectMount = false;
    assertEquals((await provider.snapshots.create(target, "retry")).id, SAVED);
    state.snapshots.push(saved);
    assertEquals(
      (await provider.snapshots.list(target)).map((entry) => entry.id),
      [SAVED],
    );
    const forbidden = await assertRejects(
      () => provider.snapshots.delete(target, SOURCE),
      TargetError,
    );
    assertEquals(forbidden.status, 403);
    assert(!calls.includes(`DELETE /snapshots/${SOURCE}`));
    await provider.snapshots.delete(target, "save");
    assertEquals(calls.at(-1), `DELETE /snapshots/${SAVED}`);
  });
});

Deno.test("DigitalOcean volume snapshot publication requires a volume and available regions", () => {
  assert(isPublishedVolumeSnapshot({ ...saved, size_gigabytes: 0 }));
  assert(!isPublishedVolumeSnapshot({ ...saved, regions: [] }));
  assert(!isPublishedVolumeSnapshot({ ...saved, regions: undefined }));
  assert(!isPublishedVolumeSnapshot({ ...saved, resource_type: "droplet" }));
});

Deno.test("DigitalOcean accepts a published zero-size volume snapshot on the first lookup", async () => {
  await withFixture(async ({ provider, calls, state }) => {
    const target = await forkWithVolume(provider);
    state.publication = [{ ...saved, size_gigabytes: 0 }];
    calls.length = 0;

    const snapshot = await provider.snapshots.create(target, "save");

    assertEquals(snapshot.id, SAVED);
    assertEquals(snapshot.state, "ready");
    assertEquals(calls.slice(2), [
      "ssh unmount",
      `POST /volumes/${VOLUME}/snapshots`,
      `GET /snapshots/${SAVED}`,
      "ssh mount",
    ]);
  });
});

Deno.test("DigitalOcean rejects start and snapshot for the same volume until snapshot remount finishes", async () => {
  await withFixture(async ({ provider, calls, state }) => {
    const target = await forkWithVolume(provider);
    const remountStarted = Promise.withResolvers<void>();
    const releaseRemount = Promise.withResolvers<void>();
    state.holdMount = () => {
      remountStarted.resolve();
      return releaseRemount.promise;
    };
    const first = provider.snapshots.create(target, "first");
    try {
      await Promise.race([remountStarted.promise, first]);
      calls.length = 0;
      const alias = { ...target, id: "alias" };
      const startConflict = await assertRejects(
        () => provider.start(alias),
        TargetError,
      );
      assertEquals([startConflict.code, startConflict.status], [
        "conflict",
        409,
      ]);
      const conflict = await assertRejects(
        () => provider.snapshots.create(alias, "second"),
        TargetError,
        `A volume snapshot is already in progress for volume ${VOLUME}`,
      );
      assertEquals([conflict.code, conflict.status], ["conflict", 409]);
      assertEquals(calls, []);
    } finally {
      releaseRemount.resolve();
      await first;
    }
    assertEquals((await provider.snapshots.create(target, "retry")).id, SAVED);
  });
});

Deno.test("DigitalOcean rejects snapshot and start for the same volume while start mounts", async () => {
  await withFixture(async ({ provider, calls, state }) => {
    const target = await forkWithVolume(provider);
    const alias = { ...target, id: "alias" };
    const mountStarted = Promise.withResolvers<void>();
    const releaseMount = Promise.withResolvers<void>();
    state.holdMount = () => {
      mountStarted.resolve();
      return releaseMount.promise;
    };
    const starting = provider.start(target);
    try {
      await Promise.race([mountStarted.promise, starting]);
      calls.length = 0;
      const snapshotConflict = await assertRejects(
        () => provider.snapshots.create(alias, "during-start"),
        TargetError,
      );
      assertEquals([snapshotConflict.code, snapshotConflict.status], [
        "conflict",
        409,
      ]);
      const startConflict = await assertRejects(
        () => provider.start(alias),
        TargetError,
      );
      assertEquals([startConflict.code, startConflict.status], [
        "conflict",
        409,
      ]);
      assertEquals(calls, []);
    } finally {
      releaseMount.resolve();
      await starting;
    }
    assertEquals((await provider.snapshots.create(target, "retry")).id, SAVED);
  });
});

Deno.test("DigitalOcean reconciles an uncertain unmount under the snapshot lock without masking its error", async () => {
  const lostTransport = new Error("SSH unmount transport failed");
  for (const failure of [lostTransport, "disconnect", "timeout"] as const) {
    await withFixture(async ({ provider, calls, state, scripts }) => {
      const target = await forkWithVolume(provider);
      const reconcileStarted = Promise.withResolvers<void>();
      const releaseReconcile = Promise.withResolvers<void>();
      state.failUnmount = failure;
      state.rejectMount = failure === lostTransport;
      state.holdMount = () => {
        reconcileStarted.resolve();
        return releaseReconcile.promise;
      };
      calls.length = 0;
      scripts.length = 0;
      const unmountError = assertRejects(() =>
        provider.snapshots.create(target, "uncertain-unmount")
      );
      try {
        await Promise.race([reconcileStarted.promise, unmountError]);
        const expectedCalls = [
          `GET /volumes/${VOLUME}`,
          "GET /droplets/42",
          "ssh unmount",
          "ssh mount",
        ];
        assertEquals(calls, expectedCalls);
        assert(scripts[1].includes('if ! mountpoint -q -- "$mount"; then'));
        assert(
          scripts[1].includes('test "$(findmnt -rn -M "$mount" -o UUID)"'),
        );
        const conflict = await assertRejects(
          () => provider.start(target),
          TargetError,
        );
        assertEquals([conflict.code, conflict.status], ["conflict", 409]);
        assertEquals(calls, expectedCalls);
      } finally {
        releaseReconcile.resolve();
        await unmountError;
      }
      const error = await unmountError;
      if (failure === lostTransport) {
        assert(error === lostTransport);
      } else {
        assert(error instanceof TargetError);
        assertEquals(error.code, "volume_unmount_failed");
      }
      state.failUnmount = undefined;
      state.rejectMount = false;
      assertEquals(
        (await provider.snapshots.create(target, "retry")).id,
        SAVED,
      );
    });
  }
});

Deno.test("DigitalOcean start waits for an active droplet and SSH before verifying the attached volume", async () => {
  await withFixture(async ({ provider, calls, bodies, state, scripts }) => {
    const target = await forkWithVolume(provider);
    state.powerOnPolls = 1;
    state.pendingReadinessProbes = 1;
    calls.length = 0;
    scripts.length = 0;
    await provider.start(target);
    assertEquals(bodies["POST /droplets/42/actions"], { type: "power_on" });
    assertEquals(calls, [
      "POST /droplets/42/actions",
      "GET /droplets/42",
      "GET /droplets/42",
      "ssh readiness",
      "ssh readiness",
      "ssh mount",
    ]);
    assert(
      scripts.every((script) => !script.includes('mkdir -p -- "$otk_tmp"')),
      "Restart readiness and mount must run even without a workspace directory",
    );
    assert(scripts[2].includes("blkid -s UUID"));
    assert(
      scripts[2].includes("/dev/disk/by-id/scsi-0DO_Volume_otk-vol-f-abc123"),
    );
    state.rejectMount = true;
    const error = await assertRejects(
      () => provider.start(target),
      TargetError,
    );
    assertEquals(error.code, "volume_mount_failed");
  });
});

Deno.test("DigitalOcean falls back to exact snapshot names after an ID lookup misses", async () => {
  await withFixture(async ({ provider, calls, bodies, state }) => {
    const target = await forkWithVolume(provider);
    state.snapshots.push(
      { ...saved, name: "123" },
      { ...saved, id: "other", name: "123-newer", created_at: "2026-12-22" },
      { ...saved, name: SOURCE },
    );
    calls.length = 0;
    await provider.snapshots.delete(target, "123");
    assertEquals(calls, [
      "GET /snapshots/123",
      "GET /snapshots",
      `DELETE /snapshots/${SAVED}`,
    ]);

    calls.length = 0;
    const forbidden = await assertRejects(
      () => provider.snapshots.delete(target, SOURCE),
      TargetError,
    );
    assertEquals(forbidden.status, 403);
    assertEquals(calls, [`GET /snapshots/${SOURCE}`]);

    calls.length = 0;
    await provider.pool.fork(pool, {
      ...request,
      overrides: { volumeSnapshot: "123" },
    });
    assertEquals(calls.slice(0, 2), ["GET /snapshots/123", "GET /snapshots"]);
    assertEquals(
      (bodies["POST /volumes"] as { snapshot_id: string }).snapshot_id,
      SAVED,
    );
  });
});
