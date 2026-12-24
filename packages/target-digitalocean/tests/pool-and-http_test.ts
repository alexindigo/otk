// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { TargetError, type TargetRecord } from "@otk/target-contract";
import { parse } from "yaml";
import {
  decodeRemotePosixScript,
  KnownHostsStore,
  type SshProcess,
  type SshSpawner,
} from "@otk/target-ssh-core";
import {
  CLOUD_INIT_EXIT_ERROR,
  CLOUD_INIT_EXIT_PENDING,
  createDigitalOceanProvider,
  type DigitalOceanCreateDropletRequest,
  type DigitalOceanDroplet,
} from "../mod.ts";

const enc = new TextEncoder();

function streamFromText(text: string): ReadableStream<Uint8Array> {
  const bytes = enc.encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function extractNonce(args: readonly string[]): string {
  const wrapped = args[args.length - 1] ?? "";
  const script = decodeRemotePosixScript(wrapped) ?? "";
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script);
  return match ? match[1] : "";
}

interface FakeDropletRecord {
  droplet: DigitalOceanDroplet;
  userData: string;
  createRequest?: DigitalOceanCreateDropletRequest;
  activateAfterGets: number;
  getCount: number;
  deleting: boolean;
  deleteDelayGetsRemaining: number;
}

interface FakeDoServer {
  readonly baseUrl: string;
  readonly droplets: Map<number, FakeDropletRecord>;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly search: string;
  }>;
  readonly injectedStatuses: Array<{
    readonly method: string;
    readonly path?: string;
    readonly status: number;
    readonly headers?: Record<string, string>;
    readonly message?: string;
  }>;
  defaultActivateAfterGets: number;
  defaultDeleteDelayGets: number;
  pageSize: number;
  shutdown(): Promise<void>;
}

function startStatefulFakeDoServer(token: string): FakeDoServer {
  const droplets = new Map<number, FakeDropletRecord>();
  const requests: Array<{ method: string; path: string; search: string }> = [];
  const injectedStatuses: Array<{
    method: string;
    path?: string;
    status: number;
    headers?: Record<string, string>;
    message?: string;
  }> = [];
  let nextId = 800_001;

  const state: Omit<FakeDoServer, "baseUrl" | "shutdown"> = {
    droplets,
    requests,
    injectedStatuses,
    defaultActivateAfterGets: 2,
    defaultDeleteDelayGets: 2,
    pageSize: 200,
  };

  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      const url = new URL(req.url);
      requests.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
      });

      if (req.headers.get("authorization") !== `Bearer ${token}`) {
        return Response.json({ message: "Unauthorized" }, { status: 401 });
      }

      const injectIdx = injectedStatuses.findIndex((item) =>
        (item.method === req.method || item.method === "*") &&
        (!item.path || item.path === url.pathname)
      );
      if (injectIdx >= 0) {
        const [inj] = injectedStatuses.splice(injectIdx, 1);
        return new Response(
          JSON.stringify({ message: inj.message ?? `Injected ${inj.status}` }),
          {
            status: inj.status,
            headers: {
              "content-type": "application/json",
              ...(inj.headers ?? {}),
            },
          },
        );
      }

      // Guardrail: reject any tag-based DELETE immediately (must NEVER happen!).
      if (req.method === "DELETE" && url.pathname === "/v2/droplets") {
        return Response.json(
          { message: "FORBIDDEN: tag-based bulk DELETE is prohibited" },
          { status: 400 },
        );
      }

      if (req.method === "GET" && url.pathname === "/v2/volumes") {
        return Response.json({ volumes: [] });
      }

      // POST /v2/droplets
      if (req.method === "POST" && url.pathname === "/v2/droplets") {
        const body = await req.json() as DigitalOceanCreateDropletRequest;
        const id = nextId++;
        const pubIp = `198.51.100.${(id % 200) + 10}`;
        const privIp = `10.124.0.${(id % 200) + 10}`;
        const droplet: DigitalOceanDroplet = {
          id,
          name: body.name,
          status: state.defaultActivateAfterGets <= 0 ? "active" : "new",
          created_at: "2026-12-16T12:00:00Z",
          region: { slug: body.region },
          tags: [...body.tags],
          networks: {
            v4: state.defaultActivateAfterGets <= 0
              ? [
                { ip_address: pubIp, type: "public" },
                { ip_address: privIp, type: "private" },
              ]
              : [],
          },
        };
        droplets.set(id, {
          droplet,
          userData: body.user_data,
          createRequest: body,
          activateAfterGets: state.defaultActivateAfterGets,
          getCount: 0,
          deleting: false,
          deleteDelayGetsRemaining: state.defaultDeleteDelayGets,
        });
        return Response.json({ droplet }, { status: 202 });
      }

      // GET /v2/droplets?tag_name=...
      if (req.method === "GET" && url.pathname === "/v2/droplets") {
        const tagName = url.searchParams.get("tag_name") ?? "";
        const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
        const matched = [...droplets.values()]
          .filter((rec) =>
            !tagName || (rec.droplet.tags ?? []).includes(tagName)
          )
          .map((rec) => rec.droplet);
        const start = (page - 1) * state.pageSize;
        const slice = matched.slice(start, start + state.pageSize);
        const hasNext = start + state.pageSize < matched.length;
        const nextUrl = hasNext
          ? `${url.origin}${url.pathname}?tag_name=${
            encodeURIComponent(tagName)
          }&per_page=200&page=${page + 1}`
          : undefined;
        return Response.json({
          droplets: slice,
          links: nextUrl ? { pages: { next: nextUrl } } : {},
        });
      }

      // GET /v2/droplets/<id>
      const idMatch = /^\/v2\/droplets\/(\d+)$/.exec(url.pathname);
      if (req.method === "GET" && idMatch) {
        const id = Number(idMatch[1]);
        const rec = droplets.get(id);
        if (!rec) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        if (rec.deleting) {
          if (rec.deleteDelayGetsRemaining > 0) {
            rec.deleteDelayGetsRemaining--;
            return Response.json({ droplet: rec.droplet });
          }
          droplets.delete(id);
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        rec.getCount++;
        if (
          rec.droplet.status !== "active" &&
          rec.getCount >= rec.activateAfterGets
        ) {
          const pubIp = `198.51.100.${(id % 200) + 10}`;
          const privIp = `10.124.0.${(id % 200) + 10}`;
          rec.droplet = {
            ...rec.droplet,
            status: "active",
            networks: {
              v4: [
                { ip_address: pubIp, type: "public" },
                { ip_address: privIp, type: "private" },
              ],
            },
          };
        }
        return Response.json({ droplet: rec.droplet });
      }

      // DELETE /v2/droplets/<id>
      if (req.method === "DELETE" && idMatch) {
        const id = Number(idMatch[1]);
        const rec = droplets.get(id);
        if (!rec) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        rec.deleting = true;
        if (rec.deleteDelayGetsRemaining <= 0) {
          droplets.delete(id);
        }
        return new Response(null, { status: 204 });
      }

      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  );

  return {
    ...state,
    baseUrl: `http://127.0.0.1:${server.addr.port}/v2`,
    shutdown: () => server.shutdown(),
  };
}

function makePoolRecord(
  overrides: Record<string, unknown> = {},
): TargetRecord {
  return {
    id: "do-pool",
    label: "DigitalOcean Pool",
    provider: "digitalocean",
    mode: "pool",
    config: {
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      image: "253848730",
      size: "s-8vcpu-16gb-480gb-intel",
      region: "sfo3",
      networkType: "public",
      sshKeyIds: "445566,aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
      sshUser: "tester",
      workspace: "/home/tester/otk",
      sshKeyPath: "/home/user/.ssh/do_ed25519",
      maxInstances: 4,
      maxTtlHours: 2,
      ...overrides,
    },
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

Deno.test("digitalocean pool fork: overrides reach create, cloud-init and pinned SSH readiness; destroy verifies exact-ID 404", async () => {
  const secretToken = "dop_v1_pool_happy_token";
  const fakeDo = startStatefulFakeDoServer(secretToken);
  const stateDir = await Deno.makeTempDir({ prefix: "otk-do-pool-happy-" });
  const knownHostsStore = new KnownHostsStore(stateDir);

  let now = 1_000_000;
  const sleeps: number[] = [];
  const sshCalls: Array<{ args: string[]; knownHostsContent?: string }> = [];
  let probeAttempt = 0;

  const fakeSsh: SshSpawner = (args): SshProcess => {
    const khArg = args.find((a) => a.startsWith("UserKnownHostsFile="));
    let knownHostsContent: string | undefined;
    if (khArg) {
      const path = khArg.slice("UserKnownHostsFile=".length);
      try {
        knownHostsContent = Deno.readTextFileSync(path);
      } catch {
        knownHostsContent = undefined;
      }
    }
    sshCalls.push({ args: [...args], knownHostsContent });
    probeAttempt++;
    const nonce = extractNonce(args);

    // Attempt 1: sshd still booting -> transport error (Connection refused).
    if (probeAttempt === 1) {
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: streamFromText(""),
        stderr: streamFromText(
          "ssh: connect to host port 22: Connection refused\n",
        ),
        status: Promise.resolve({ code: 255 }),
        kill() {},
      };
    }
    // Attempt 2: sshd up, cloud-init still running -> exit 41.
    if (probeAttempt === 2) {
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: streamFromText(""),
        stderr: streamFromText(
          `\nOTK-EXIT:${nonce}:${CLOUD_INIT_EXIT_PENDING}:\n`,
        ),
        status: Promise.resolve({ code: CLOUD_INIT_EXIT_PENDING }),
        kill() {},
      };
    }
    // Attempt 3: cloud-init done + workspace & workspace/tmp writable -> exit 0.
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: streamFromText(""),
      stderr: streamFromText(`\nOTK-EXIT:${nonce}:0:\n`),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };

  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      ssh: fakeSsh,
      knownHostsStore,
      stateDir,
      resolveSecret: () => Promise.resolve(secretToken),
      clock: () => now,
      sleep: (ms, signal) => {
        if (signal?.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
      readyPollIntervalMs: 100,
      readyTimeoutMs: 10_000,
      destroyPollIntervalMs: 50,
      destroyPollMaxIntervalMs: 200,
      destroyTimeoutMs: 5_000,
    });

    const pool = makePoolRecord();
    const blocked = await assertRejects(
      () =>
        provider.pool.fork(pool, {
          instanceID: "f-aabbcc112233",
          installID: "install-alpha",
          ttlExpiresAt: now + 3_600_000,
          overrides: { sshKeyIds: "123" },
        }),
      TargetError,
      "Unsupported DigitalOcean fork override: sshKeyIds",
    );
    assertEquals([blocked.code, blocked.status], ["invalid_request", 400]);
    assertEquals(fakeDo.requests, []);

    const result = await provider.pool.fork(pool, {
      instanceID: "f-aabbcc112233",
      installID: "install-alpha",
      ttlExpiresAt: now + 3_600_000,
      name: "pr7",
      overrides: {
        image: "253973116",
        size: "c2-16vcpu-32gb-intel",
        region: "ams3",
        sshUser: "builder",
        workspace: "/home/builder/work",
        networkType: "private",
        port: "2222",
      },
    });

    const dropletId = Number(result.externalRef);
    assert(Number.isSafeInteger(dropletId) && dropletId >= 800_001);

    // The caller selects the image, size and region; SSH keys remain pool-owned.
    const rec = fakeDo.droplets.get(dropletId)!;
    assertEquals(rec.createRequest?.image, 253973116);
    assertEquals(rec.createRequest?.size, "c2-16vcpu-32gb-intel");
    assertEquals(rec.createRequest?.region, "ams3");
    assertEquals(rec.createRequest?.ssh_keys, [
      445566,
      "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
    ]);
    assertEquals(rec.createRequest?.tags, [
      "otk-target",
      "otk-inst-f-aabbcc112233",
      "otk-install-install-alpha",
    ]);
    assert(rec.userData.startsWith("#cloud-config\n"));
    const cloudConfig = parse(rec.userData);
    assert(
      cloudConfig.ssh_keys.ed25519_private.startsWith(
        "-----BEGIN OPENSSH PRIVATE KEY-----\n",
      ),
    );
    assert(rec.userData.includes("/home/builder/work/tmp"));
    assert(rec.userData.includes("runuser -u 'builder'"));

    // Extract injected public key from cloud-init and verify FIRST SSH call ALREADY pre-pinned it!
    const [keyType, keyBlob] = (cloudConfig.ssh_keys.ed25519_public as string)
      .split(/\s+/);
    assertEquals(keyType, "ssh-ed25519");
    const privateIp = rec.droplet.networks?.v4?.find((net) =>
      net.type === "private"
    )?.ip_address;
    assert(privateIp);

    assertEquals(sshCalls.length, 3);
    for (const call of sshCalls) {
      assertEquals(call.args.slice(-5, -1), ["-l", "builder", "--", privateIp]);
      assertEquals(call.args[call.args.indexOf("-p") + 1], "2222");
      assert(call.args.includes("/home/user/.ssh/do_ed25519"));
      const probe = decodeRemotePosixScript(call.args.at(-1) ?? "");
      assert(probe?.includes("/home/builder/work"));
      assert(
        call.args.includes("StrictHostKeyChecking=yes"),
        "every SSH call including the first must enforce StrictHostKeyChecking=yes (zero TOFU)",
      );
      assert(
        !call.args.includes("StrictHostKeyChecking=accept-new"),
        "must never use accept-new on DO droplets",
      );
      assert(
        call.knownHostsContent?.includes(
          `[${privateIp}]:2222 ${keyType} ${keyBlob}`,
        ),
        "known_hosts must be pre-pinned with the exact cloud-init Ed25519 public key before first SSH",
      );
    }

    // Verify returned config and self-contained destroyMeta (no raw token).
    assertEquals(result.config.dropletId, dropletId);
    assertEquals(result.config.apiTokenRef, "env:DIGITALOCEAN_ACCESS_TOKEN");
    assertEquals(result.config.sshKeyPath, "/home/user/.ssh/do_ed25519");
    assertEquals(result.config.networkType, "private");
    assertEquals(result.config.port, 2222);
    assertEquals(result.config.sshUser, "builder");
    assertEquals(provider.workspaceOf(result.config), "/home/builder/work");
    assertEquals(
      result.config.knownHosts,
      knownHostsStore.pathFor("f-aabbcc112233"),
    );
    assertEquals(result.destroyMeta, {
      provider: "digitalocean",
      dropletId,
      instanceID: "f-aabbcc112233",
      installID: "install-alpha",
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      region: "ams3",
    });
    assert(!JSON.stringify(result).includes(secretToken));

    // Exact-ID HTTP 404 destroy with delayed 200 -> 200 -> 404 polling.
    const reqsBeforeDestroy = fakeDo.requests.length;
    await provider.pool.destroy(result.destroyMeta, result.externalRef);

    const destroyReqs = fakeDo.requests.slice(reqsBeforeDestroy);
    assertEquals(destroyReqs[0], {
      method: "DELETE",
      path: `/v2/droplets/${dropletId}`,
      search: "",
    });
    // Must have polled GET /v2/droplets/<id> 3 times (200, 200, then 404).
    const getPolls = destroyReqs.filter((r) =>
      r.method === "GET" && r.path === `/v2/droplets/${dropletId}`
    );
    assertEquals(getPolls.length, 3);
    assertEquals(fakeDo.droplets.has(dropletId), false);
    assertEquals(await knownHostsStore.hasPinned("f-aabbcc112233"), false);

    // Zero tag-based DELETE requests ever sent.
    const tagDeletes = fakeDo.requests.filter((r) =>
      r.method === "DELETE" && r.search.includes("tag_name")
    );
    assertEquals(tagDeletes, []);

    // Idempotent destroy when DELETE itself returns 404.
    await provider.pool.destroy(result.destroyMeta, result.externalRef);
  } finally {
    await fakeDo.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("digitalocean pool fork cleans up droplet by exact ID on cloud-init error and mid-fork abort", async () => {
  const secretToken = "dop_v1_cleanup_token";
  const fakeDo = startStatefulFakeDoServer(secretToken);
  fakeDo.defaultActivateAfterGets = 0;
  fakeDo.defaultDeleteDelayGets = 1;
  const stateDir = await Deno.makeTempDir({ prefix: "otk-do-pool-cleanup-" });
  const knownHostsStore = new KnownHostsStore(stateDir);

  let now = 2_000_000;
  const abortController = new AbortController();
  let mode: "cloud-init-error" | "abort-mid-ssh" = "cloud-init-error";

  const fakeSsh: SshSpawner = (args): SshProcess => {
    const nonce = extractNonce(args);
    if (mode === "cloud-init-error") {
      return {
        stdin: new WritableStream<Uint8Array>(),
        stdout: streamFromText(""),
        stderr: streamFromText(
          `\nOTK-EXIT:${nonce}:${CLOUD_INIT_EXIT_ERROR}:\n`,
        ),
        status: Promise.resolve({ code: CLOUD_INIT_EXIT_ERROR }),
        kill() {},
      };
    }
    abortController.abort();
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: streamFromText(""),
      stderr: streamFromText(
        `\nOTK-EXIT:${nonce}:${CLOUD_INIT_EXIT_PENDING}:\n`,
      ),
      status: Promise.resolve({ code: CLOUD_INIT_EXIT_PENDING }),
      kill() {},
    };
  };

  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      ssh: fakeSsh,
      knownHostsStore,
      stateDir,
      resolveSecret: () => Promise.resolve(secretToken),
      clock: () => now,
      sleep: (ms, signal) => {
        if (signal?.aborted) {
          return Promise.reject(new DOMException("Aborted", "AbortError"));
        }
        now += ms;
        return Promise.resolve();
      },
      readyPollIntervalMs: 50,
      readyTimeoutMs: 5_000,
      destroyPollIntervalMs: 25,
      destroyTimeoutMs: 5_000,
    });

    // 1. Cloud-init error -> immediate exact-ID destroy + known_hosts removal.
    mode = "cloud-init-error";
    const err = await assertRejects(
      () =>
        provider.pool.fork(makePoolRecord(), {
          instanceID: "f-err00001",
          installID: "install-beta",
          ttlExpiresAt: now + 3_600_000,
        }),
      TargetError,
    );
    assertEquals(err.code, "cloud_init_failed");
    assertEquals(fakeDo.droplets.size, 0);
    assertEquals(await knownHostsStore.hasPinned("f-err00001"), false);

    // 2. Abort mid-fork -> still destroys droplet by exact ID before rethrowing!
    mode = "abort-mid-ssh";
    await assertRejects(
      () =>
        provider.pool.fork(
          makePoolRecord(),
          {
            instanceID: "f-abrt0002",
            installID: "install-beta",
            ttlExpiresAt: now + 3_600_000,
          },
          abortController.signal,
        ),
    );
    assertEquals(fakeDo.droplets.size, 0);
    assertEquals(await knownHostsStore.hasPinned("f-abrt0002"), false);

    // 3. Fails closed before creating any droplet when KnownHostsStore/stateDir is absent.
    const noStoreProvider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      ssh: fakeSsh,
      resolveSecret: () => Promise.resolve(secretToken),
    });
    const reqsBefore = fakeDo.requests.length;
    const noStoreErr = await assertRejects(
      () =>
        noStoreProvider.pool.fork(makePoolRecord(), {
          instanceID: "f-nostore3",
          installID: "install-beta",
          ttlExpiresAt: now + 3_600_000,
        }),
      TargetError,
    );
    assertEquals(noStoreErr.code, "known_hosts_unavailable");
    assertEquals(fakeDo.requests.length, reqsBefore);
  } finally {
    await fakeDo.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("digitalocean pool destroy refuses to resolve before HTTP 404 and rejects mismatched externalRef", async () => {
  const secretToken = "dop_v1_destroy_404_token";
  const fakeDo = startStatefulFakeDoServer(secretToken);
  fakeDo.droplets.set(900_001, {
    droplet: {
      id: 900_001,
      name: "stuck-droplet",
      status: "active",
      tags: ["otk-target", "otk-inst-f-stuck1", "otk-install-inst1"],
      networks: { v4: [{ ip_address: "198.51.100.99", type: "public" }] },
    },
    userData: "",
    activateAfterGets: 0,
    getCount: 0,
    deleting: false,
    // Keep returning 200 far beyond destroyTimeoutMs.
    deleteDelayGetsRemaining: 50,
  });

  let now = 3_000_000;
  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      resolveSecret: () => Promise.resolve(secretToken),
      clock: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
      destroyPollIntervalMs: 100,
      destroyPollMaxIntervalMs: 400,
      destroyTimeoutMs: 500,
    });

    // Rejects mismatched externalRef without calling DELETE.
    const mismatchErr = await assertRejects(
      () =>
        provider.pool.destroy(
          {
            dropletId: 900_001,
            apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
            instanceID: "f-stuck1",
          },
          "900002",
        ),
      TargetError,
    );
    assertEquals(mismatchErr.code, "destroy_ownership_mismatch");
    assertEquals(
      fakeDo.requests.filter((r) => r.method === "DELETE").length,
      0,
    );

    // Must NOT resolve when GET continues returning 200 instead of 404.
    const timeoutErr = await assertRejects(
      () =>
        provider.pool.destroy(
          {
            dropletId: 900_001,
            apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
            instanceID: "f-stuck1",
          },
          "900001",
        ),
      TargetError,
    );
    assertEquals(timeoutErr.code, "destroy_verification_timeout");
  } finally {
    await fakeDo.shutdown();
  }
});

Deno.test("digitalocean listManaged discovers paginated orphans by otk-install tag and supports rate-limit (429) & 5xx retries", async () => {
  const secretToken = "dop_v1_reconcile_retry_token";
  const fakeDo = startStatefulFakeDoServer(secretToken);
  fakeDo.pageSize = 2; // Force multi-page pagination!
  fakeDo.defaultDeleteDelayGets = 0;

  // Populate 3 owned droplets (spanning 2 pages), 1 droplet without otk-inst tag, and 1 other-install droplet.
  for (
    const d of [
      {
        id: 700_001,
        name: "otk-f-orph01",
        status: "active",
        created_at: "2026-12-16T10:00:00Z",
        region: { slug: "sfo3" },
        tags: ["otk-target", "otk-inst-f-orph01", "otk-install-home-1"],
      },
      {
        id: 700_002,
        name: "otk-f-orph02",
        status: "active",
        created_at: "2026-12-16T10:05:00Z",
        region: { slug: "sfo3" },
        tags: ["otk-target", "otk-inst-f-orph02", "otk-install-home-1"],
      },
      {
        id: 700_003,
        name: "otk-f-orph03",
        status: "off",
        created_at: "2026-12-16T10:10:00Z",
        region: { slug: "nyc1" },
        tags: ["otk-target", "otk-inst-f-orph03", "otk-install-home-1"],
      },
      {
        id: 700_004,
        name: "missing-inst-tag",
        status: "active",
        tags: ["otk-target", "otk-install-home-1"],
      },
      {
        id: 700_005,
        name: "other-install",
        status: "active",
        tags: ["otk-target", "otk-inst-f-other05", "otk-install-home-2"],
      },
    ]
  ) {
    fakeDo.droplets.set(d.id, {
      droplet: d,
      userData: "",
      activateAfterGets: 0,
      getCount: 0,
      deleting: false,
      deleteDelayGetsRemaining: 0,
    });
  }

  // Inject HTTP 429 (with Retry-After) + HTTP 503 before GET succeeds, and HTTP 502 before DELETE succeeds!
  fakeDo.injectedStatuses.push(
    {
      method: "GET",
      path: "/v2/droplets",
      status: 429,
      headers: { "retry-after": "1" },
    },
    {
      method: "GET",
      path: "/v2/droplets",
      status: 503,
      message: "Temporarily unavailable",
    },
    { method: "DELETE", status: 502, message: "Bad gateway" },
  );

  let now = 4_000_000;
  const sleeps: number[] = [];

  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      resolveSecret: () => Promise.resolve(secretToken),
      clock: () => now,
      sleep: (ms) => {
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
      maxApiRetries: 3,
      apiRetryBaseDelayMs: 100,
      apiRetryMaxDelayMs: 5_000,
      destroyPollIntervalMs: 10,
      destroyTimeoutMs: 2_000,
    });

    const pool = makePoolRecord();
    const managed = await provider.pool.listManaged!(pool, "home-1");
    assertEquals(
      managed.map((m) => ({
        instanceID: m.instanceID,
        externalRef: m.externalRef,
      })),
      [
        { instanceID: "f-orph01", externalRef: "700001" },
        { instanceID: "f-orph02", externalRef: "700002" },
        { instanceID: "f-orph03", externalRef: "700003" },
      ],
    );
    assertEquals(
      managed[0].destroyMeta.apiTokenRef,
      "env:DIGITALOCEAN_ACCESS_TOKEN",
    );
    assertEquals(managed[2].destroyMeta.region, "nyc1");
    // Observed Retry-After (1000ms) + 503 backoff!
    assert(sleeps.includes(1_000));

    // Destroy an orphan returned by listManaged (hits injected 502 first, retries, confirms 404).
    await provider.pool.destroy(managed[0].destroyMeta, managed[0].externalRef);
    assertEquals(fakeDo.droplets.has(700_001), false);

    // Exhausting retries on persistent 429 throws do_rate_limited without leaking token.
    for (let attempt = 0; attempt <= 3; attempt++) {
      fakeDo.injectedStatuses.push({
        method: "GET",
        path: "/v2/droplets",
        status: 429,
        headers: { "retry-after": "0" },
      });
    }
    const rateErr = await assertRejects(
      () => provider.pool.listManaged!(pool, "home-1"),
      TargetError,
    );
    assertEquals(rateErr.code, "do_rate_limited");
    assert(!rateErr.message.includes(secretToken));
  } finally {
    await fakeDo.shutdown();
  }
});

Deno.test("digitalocean pool fork with networkType=private pins and connects strictly to VPC private IPv4", async () => {
  const secretToken = "dop_v1_vpc_token";
  const fakeDo = startStatefulFakeDoServer(secretToken);
  fakeDo.defaultActivateAfterGets = 0;
  fakeDo.defaultDeleteDelayGets = 0;
  const stateDir = await Deno.makeTempDir({ prefix: "otk-do-pool-vpc-" });
  const knownHostsStore = new KnownHostsStore(stateDir);
  const observedHosts: string[] = [];

  const fakeSsh: SshSpawner = (args): SshProcess => {
    const dashDash = args.indexOf("--");
    if (dashDash >= 0 && args[dashDash + 1]) {
      observedHosts.push(args[dashDash + 1]);
    }
    const nonce = extractNonce(args);
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: streamFromText(""),
      stderr: streamFromText(`\nOTK-EXIT:${nonce}:0:\n`),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };

  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: fakeDo.baseUrl,
      ssh: fakeSsh,
      knownHostsStore,
      stateDir,
      resolveSecret: () => Promise.resolve(secretToken),
    });

    const result = await provider.pool.fork(
      makePoolRecord({ networkType: "private", image: "ubuntu-24-04-x64" }),
      {
        instanceID: "f-vpc00001",
        installID: "install-vpc",
        ttlExpiresAt: Date.now() + 3_600_000,
      },
    );

    assertEquals(observedHosts.length, 1);
    assert(
      observedHosts[0].startsWith("10.124.0."),
      `expected private VPC IPv4, got ${observedHosts[0]}`,
    );
    const pinned = await Deno.readTextFile(
      knownHostsStore.pathFor("f-vpc00001"),
    );
    assert(pinned.startsWith(`${observedHosts[0]} ssh-ed25519 `));

    await provider.pool.destroy(result.destroyMeta, result.externalRef);
    assertEquals(fakeDo.droplets.size, 0);
  } finally {
    await fakeDo.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

const activeDroplet = {
  id: 812_345,
  name: "deadline-probe",
  status: "active",
  networks: { v4: [{ ip_address: "198.51.100.25", type: "public" }] },
};

function responseAfterAbortWindow(
  signal: AbortSignal | null | undefined,
  response: Response,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(fallback);
      reject(signal?.reason);
    };
    // Give the old unbounded implementation a way to settle and fail the test.
    const fallback = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(response);
    }, 400);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

for (const stall of ["DELETE", "GET"] as const) {
  Deno.test(`digitalocean destroy deadline cancels a pending ${stall}`, async () => {
    const observed: string[] = [];
    const provider = createDigitalOceanProvider({
      resolveSecret: () => Promise.resolve("destroy-test-token"),
      destroyTimeoutMs: 35,
      fetchFn: (_url, options) => {
        const method = options!.method!;
        observed.push(method);
        const response = new Response(null, {
          status: method === "DELETE" ? 204 : 404,
        });
        return method === stall
          ? responseAfterAbortWindow(options?.signal, response)
          : Promise.resolve(response);
      },
    });
    const error = await assertRejects(
      () =>
        provider.pool.destroy({
          dropletId: activeDroplet.id,
          apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
        }, String(activeDroplet.id)),
      TargetError,
    );
    assertEquals(error.code, "destroy_verification_timeout");
    assertEquals(observed, stall === "DELETE" ? ["DELETE"] : ["DELETE", "GET"]);
  });
}

for (const stall of ["GET body", "SSH"] as const) {
  Deno.test(`digitalocean fork deadline cancels a pending ${stall} and independently verifies cleanup`, async () => {
    const stateDir = await Deno.makeTempDir();
    const knownHostsStore = new KnownHostsStore(stateDir);
    const observed: string[] = [];
    let deleting = false;
    const ssh: SshSpawner = (args) => {
      observed.push("SSH");
      const status = Promise.withResolvers<{ code: number }>();
      let finish: () => void;
      const stderr = new ReadableStream<Uint8Array>({
        start(stream) {
          finish = () => {
            stream.enqueue(enc.encode(`\nOTK-EXIT:${extractNonce(args)}:0:\n`));
            stream.close();
            status.resolve({ code: 0 });
          };
        },
      });
      const fallback = setTimeout(() => finish(), 900);
      return {
        stdin: new WritableStream(),
        stdout: streamFromText(""),
        stderr,
        status: status.promise,
        kill() {
          observed.push("SSH stopped");
          clearTimeout(fallback);
          finish();
        },
      };
    };
    const provider = createDigitalOceanProvider({
      resolveSecret: () => Promise.resolve("fork-test-token"),
      readyTimeoutMs: 70,
      readyPollIntervalMs: 1,
      destroyTimeoutMs: 2_000,
      knownHostsStore,
      ssh,
      fetchFn: (_url, options) => {
        const method = options!.method!;
        observed.push(method);
        if (method === "POST") {
          return Promise.resolve(Response.json({
            droplet: stall === "GET body"
              ? { ...activeDroplet, status: "new" }
              : activeDroplet,
          }));
        }
        if (method === "DELETE") {
          assertEquals(options?.signal?.aborted ?? false, false);
          deleting = true;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (deleting) {
          return Promise.resolve(new Response(null, { status: 404 }));
        }
        return Promise.resolve(
          new Response(
            new ReadableStream({
              async start(stream) {
                try {
                  const response = await responseAfterAbortWindow(
                    options?.signal,
                    Response.json({ droplet: activeDroplet }),
                  );
                  stream.enqueue(new Uint8Array(await response.arrayBuffer()));
                  stream.close();
                } catch (error) {
                  stream.error(error);
                }
              },
            }),
          ),
        );
      },
    });

    try {
      const error = await assertRejects(
        () =>
          provider.pool.fork(makePoolRecord(), {
            instanceID: "f-stall001",
            installID: "install-a",
            ttlExpiresAt: Date.now() + 60_000,
          }),
        TargetError,
      );
      assertEquals(
        error.code,
        stall === "GET body"
          ? "droplet_ready_timeout"
          : "droplet_ssh_ready_timeout",
      );
      assertEquals(
        observed,
        stall === "GET body"
          ? ["POST", "GET", "DELETE", "GET"]
          : ["POST", "SSH", "SSH stopped", "DELETE", "GET"],
      );
      assertEquals(await knownHostsStore.hasPinned("f-stall001"), false);
    } finally {
      await Deno.remove(stateDir, { recursive: true });
    }
  });
}
