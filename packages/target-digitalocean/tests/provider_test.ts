// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { encodeBase64 } from "@std/encoding/base64";
import { createHash } from "node:crypto";
import { join } from "@std/path";
import {
  TargetError,
  type TargetExecEvent,
  type TargetProvider,
  type TargetPullEvent,
  type TargetRecord,
} from "@otk/target-contract";
import {
  decodeRemotePosixScript,
  KnownHostsStore,
  type SshProcess,
  type SshSpawner,
} from "@otk/target-ssh-core";
import {
  buildCloudInitUserData,
  createDigitalOceanProvider,
  defaultResolveDigitalOceanSecret,
  type DigitalOceanDroplet,
  encodeOpenSshEd25519KeyPair,
  formatDoForkTags,
  formatDropletName,
  formatKnownHostsLine,
  generateEphemeralEd25519HostKey,
  hasDoInstallTag,
  mapDigitalOceanState,
  parseDigitalOceanSecretRef,
  parseDoImagePayload,
  parseDoInstanceTag,
  parseDoSshKeyIds,
  parseRetryDelayMs,
  publicDigitalOceanConfig,
  resolveDigitalOceanForkConfig,
  selectDropletIpv4,
  validateCloudInitExtra,
  validateDigitalOceanPoolConfig,
  validateDigitalOceanStaticConfig,
  validateDropletId,
} from "../mod.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

Deno.test("DigitalOcean fork overrides preserve host settings and use pool defaults for omitted fields", () => {
  const defaults = validateDigitalOceanPoolConfig({
    apiTokenRef: "env:DO_API_TOKEN",
    image: "ubuntu-24-04-x64",
    size: "s-4vcpu-8gb",
    region: "sfo3",
    sshUser: "tester",
    workspace: "/home/tester/work",
    port: 2222,
    sshKeyPath: "/home/user/.ssh/do_ed25519",
    sshKeyIds: "445566",
    maxInstances: 3,
    maxTtlHours: 2,
    cloudInitExtra: "packages: [rsync]",
  });

  assertEquals(resolveDigitalOceanForkConfig(defaults, undefined), defaults);
  assertEquals(resolveDigitalOceanForkConfig(defaults, {}), defaults);
  const resolved = resolveDigitalOceanForkConfig(defaults, {
    image: 253973116,
    size: "c2-16vcpu-32gb-intel",
    region: "ams3",
    sshUser: "builder",
    workspace: "/home/builder/work",
    networkType: "private",
    port: "2200",
  });
  assertEquals(resolved, {
    ...defaults,
    image: "253973116",
    size: "c2-16vcpu-32gb-intel",
    region: "ams3",
    sshUser: "builder",
    workspace: "/home/builder/work",
    networkType: "private",
    port: 2200,
  });
  for (const image of ["253973116", "custom-image-slug"]) {
    assertEquals(resolveDigitalOceanForkConfig(defaults, { image }), {
      ...defaults,
      image,
    });
  }
  assertEquals(
    resolveDigitalOceanForkConfig(defaults, { port: "22" }).port,
    undefined,
  );
  assertEquals(defaults.port, 2222);

  for (
    const key of [
      "apiTokenRef",
      "sshKeyPath",
      "sshKeyIds",
      "maxInstances",
      "maxTtlHours",
      "cloudInitExtra",
      "dropletId",
      "knownHosts",
      "unknown",
      "__proto__",
      "constructor",
      "prototype",
    ]
  ) {
    const err = assertThrows(
      () => resolveDigitalOceanForkConfig(defaults, { [key]: "override" }),
      TargetError,
      key,
    );
    assertEquals([err.code, err.status], ["invalid_request", 400]);
  }
  for (
    const overrides of [
      { image: -10 },
      { size: "not a slug" },
      { region: "not a region" },
      { sshUser: "wrong user" },
      { workspace: "/tmp/work" },
      { networkType: "overlay" },
      { port: "70000" },
      { port: true },
    ]
  ) {
    const err = assertThrows(
      () => resolveDigitalOceanForkConfig(defaults, overrides),
      TargetError,
    );
    assertEquals([err.code, err.status], ["invalid_request", 400]);
  }
});

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeTargetRecord(
  id: string,
  config: Record<string, unknown>,
  mode: "static" | "pool" = "static",
): TargetRecord {
  return {
    id,
    label: `DO ${id}`,
    provider: "digitalocean",
    mode,
    config,
    capabilities: { lifecycle: { start: true, stop: true } },
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

function extractNonce(args: readonly string[]): string {
  const wrapped = args[args.length - 1] ?? "";
  const script = decodeRemotePosixScript(wrapped) ?? "";
  const match = /otk_nonce='([a-f0-9]+)'/.exec(script);
  return match ? match[1] : "";
}

Deno.test("digitalocean advertises volume snapshots and redacts secrets in publicConfig", () => {
  const provider: TargetProvider = createDigitalOceanProvider();
  assertEquals(provider.kind, "digitalocean");
  assertEquals(provider.descriptor.modes, ["static", "pool"]);
  assertEquals(provider.descriptor.supportedCapabilities.lifecycle, {
    start: true,
    stop: true,
  });
  const capabilities = {
    list: true,
    create: true,
    revert: false,
    delete: true,
  };
  assertEquals(
    provider.descriptor.supportedCapabilities.snapshots,
    capabilities,
  );
  assertEquals(
    provider.snapshotCapabilitiesFor?.({ dropletId: 424242 }),
    undefined,
  );
  assertEquals(
    provider.snapshotCapabilitiesFor?.({
      volumeId: "volume-id",
      volumeName: "otk-vol-f-01",
      mount: "/work",
    }),
    capabilities,
  );

  const pub = publicDigitalOceanConfig({
    dropletId: 424242,
    apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
    rawToken: "dop_v1_supersecret_should_never_leak",
    networkType: "private",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/do_ed25519",
    knownHosts: "/home/user/.ssh/do_known_hosts",
    unknownExtra: "drop-me",
  });
  assertEquals(pub, {
    dropletId: 424242,
    networkType: "private",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/do_ed25519",
    knownHosts: "/home/user/.ssh/do_known_hosts",
  });
  assert(!("apiTokenRef" in pub));
  assert(!("rawToken" in pub));
  assert(!("unknownExtra" in pub));
});

Deno.test("digitalocean secret ref validation rejects raw tokens, disallowed env vars, symlinks, and loose perms", async () => {
  const rawToken = "dop_v1_abcdef0123456789abcdef0123456789abcdef0123456789";
  const err = assertThrows(
    () => parseDigitalOceanSecretRef(rawToken),
    TargetError,
  );
  assertEquals(err.code, "invalid_secret_ref");
  assert(!err.message.includes(rawToken), "must never echo raw token");
  assert(!err.safeMessage.includes(rawToken), "must never echo raw token");

  assertThrows(() => parseDigitalOceanSecretRef("env:HOME"), TargetError);
  assertThrows(() => parseDigitalOceanSecretRef("env:PATH"), TargetError);
  assertThrows(
    () => parseDigitalOceanSecretRef("file:../other-secret"),
    TargetError,
  );
  assertThrows(
    () => parseDigitalOceanSecretRef("file:/etc/passwd"),
    TargetError,
  );

  assertEquals(parseDigitalOceanSecretRef("env:DIGITALOCEAN_ACCESS_TOKEN"), {
    kind: "env",
    name: "DIGITALOCEAN_ACCESS_TOKEN",
  });
  assertEquals(parseDigitalOceanSecretRef("env:DO_API_TOKEN"), {
    kind: "env",
    name: "DO_API_TOKEN",
  });
  assertEquals(parseDigitalOceanSecretRef("file:do-prod.token"), {
    kind: "file",
    name: "do-prod.token",
  });

  const secretsDir = await Deno.makeTempDir({ prefix: "otk-do-secrets-" });
  try {
    const goodPath = join(secretsDir, "do-token");
    await Deno.writeTextFile(goodPath, "  secret-from-file-123  \n");
    await Deno.chmod(goodPath, 0o600);
    assertEquals(
      await defaultResolveDigitalOceanSecret("file:do-token", { secretsDir }),
      "secret-from-file-123",
    );

    const loosePath = join(secretsDir, "loose-token");
    await Deno.writeTextFile(loosePath, "loose-secret");
    await Deno.chmod(loosePath, 0o644);
    await assertRejects(
      () =>
        defaultResolveDigitalOceanSecret("file:loose-token", { secretsDir }),
      TargetError,
      "0600",
    );

    const linkPath = join(secretsDir, "link-token");
    await Deno.symlink(goodPath, linkPath);
    await assertRejects(
      () => defaultResolveDigitalOceanSecret("file:link-token", { secretsDir }),
      TargetError,
      "non-symlink",
    );

    assertEquals(
      await defaultResolveDigitalOceanSecret("env:DIGITALOCEAN_ACCESS_TOKEN", {
        getEnv: (k) =>
          k === "DIGITALOCEAN_ACCESS_TOKEN" ? "env-tok-9" : undefined,
      }),
      "env-tok-9",
    );
  } finally {
    await Deno.remove(secretsDir, { recursive: true });
  }
});

Deno.test("digitalocean static and pool config validation enforces strict invariants", () => {
  const staticCfg = validateDigitalOceanStaticConfig({
    dropletId: "123456789",
    apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
    networkType: "private",
    sshUser: "tester",
    workspace: "/home/tester/otk/",
    port: 2222,
    sshKeyPath: "/home/user/.ssh/do_ed25519",
  });
  assertEquals(staticCfg, {
    dropletId: 123456789,
    apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
    networkType: "private",
    sshUser: "tester",
    workspace: "/home/tester/otk",
    port: 2222,
    sshKeyPath: "/home/user/.ssh/do_ed25519",
  });

  // Preserves apiTokenRef from existing config on edit when omitted.
  const edited = validateDigitalOceanStaticConfig(
    {
      dropletId: 123456789,
      networkType: "public",
      sshUser: "tester",
      workspace: "/home/tester/otk",
    },
    staticCfg,
  );
  assertEquals(edited.apiTokenRef, "env:DIGITALOCEAN_ACCESS_TOKEN");

  // Rejects /tmp workspace, raw tokens, and invalid droplet IDs.
  assertThrows(
    () =>
      validateDigitalOceanStaticConfig({
        dropletId: 123,
        apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
        workspace: "/tmp/work",
      }),
    TargetError,
  );
  assertThrows(() => validateDropletId("0"), TargetError);
  assertThrows(() => validateDropletId("-5"), TargetError);
  assertThrows(() => validateDropletId("123?tag_name=x"), TargetError);

  // Pool config validation.
  const poolCfg = validateDigitalOceanPoolConfig({
    apiTokenRef: "file:do-prod",
    image: 253848730,
    region: "SFO3",
    networkType: "public",
    sshKeyIds:
      "111222, AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99, 111222",
    sshUser: "tester",
    workspace: "/home/tester/work",
    sshKeyPath: "/home/user/.ssh/do_ed25519",
    maxInstances: 3,
    maxTtlHours: 2,
    cloudInitExtra: "package_update: false\nruncmd:\n  - echo hi",
  });
  assertEquals(poolCfg.image, "253848730");
  assertEquals(parseDoImagePayload(poolCfg.image), 253848730);
  assertEquals(parseDoImagePayload("ubuntu-24-04-x64"), "ubuntu-24-04-x64");
  assertEquals(poolCfg.size, "s-4vcpu-8gb");
  assertEquals(poolCfg.region, "sfo3");
  assertEquals(
    poolCfg.sshKeyIds,
    "111222,aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
  );
  assertEquals(parseDoSshKeyIds(poolCfg.sshKeyIds).apiValues, [
    111222,
    "aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99",
  ]);

  // Pool requires sshKeyPath and forbids ssh_keys override in cloudInitExtra.
  assertThrows(
    () =>
      validateDigitalOceanPoolConfig({
        apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
        image: "ubuntu-24-04-x64",
        region: "sfo3",
        sshKeyIds: "111222",
        sshUser: "tester",
        workspace: "/home/tester/work",
      }),
    TargetError,
    "sshKeyPath",
  );
  assertThrows(
    () => validateCloudInitExtra("ssh_keys:\n  ed25519_private: bad"),
    TargetError,
    "ssh_keys",
  );
});

Deno.test("digitalocean tags, hostname formatting, state mapping, IPv4 selection, and retry delay helpers", () => {
  const tags = formatDoForkTags("f-abc12345", "inst-xyz");
  assertEquals(tags, [
    "otk-target",
    "otk-inst-f-abc12345",
    "otk-install-inst-xyz",
  ]);
  assertEquals(parseDoInstanceTag(tags), "f-abc12345");
  assert(hasDoInstallTag(tags, "inst-xyz"));
  assert(!hasDoInstallTag(tags, "inst-other"));
  assertEquals(
    formatDropletName("f-abc12345", "My Build!"),
    "otk-my-build-f-abc12345",
  );

  assertEquals(mapDigitalOceanState("active"), "running");
  assertEquals(mapDigitalOceanState("off"), "stopped");
  assertEquals(mapDigitalOceanState("new"), "starting");
  assertEquals(mapDigitalOceanState("weird"), "unknown");

  const droplet: DigitalOceanDroplet = {
    id: 100,
    name: "d1",
    status: "active",
    networks: {
      v4: [
        { ip_address: "10.124.0.5", type: "private" },
        { ip_address: "198.51.100.7", type: "public" },
      ],
    },
  };
  assertEquals(selectDropletIpv4(droplet, "public"), "198.51.100.7");
  assertEquals(selectDropletIpv4(droplet, "private"), "10.124.0.5");

  const publicOnly: DigitalOceanDroplet = {
    id: 101,
    name: "d2",
    status: "active",
    networks: { v4: [{ ip_address: "198.51.100.8", type: "public" }] },
  };
  assertEquals(selectDropletIpv4(publicOnly, "private"), undefined);

  // Retry-After and RateLimit-Reset parsing.
  assertEquals(
    parseRetryDelayMs(new Headers({ "retry-after": "2" }), 0, 100, 5_000, 1000),
    2_000,
  );
  assertEquals(
    parseRetryDelayMs(
      new Headers({ "ratelimit-reset": "105" }),
      0,
      100,
      10_000,
      100_000,
    ),
    5_000,
  );
  assertEquals(parseRetryDelayMs(new Headers(), 2, 100, 5_000, 1000), 400);
});

Deno.test("digitalocean ephemeral Ed25519 host key generation, known_hosts formatting, and cloud-init YAML", async () => {
  const deterministic = encodeOpenSshEd25519KeyPair(
    new Uint8Array(32).fill(7),
    new Uint8Array(32).fill(9),
    "otk-test",
    0x11223344,
  );
  assert(
    deterministic.privateKeyPem.startsWith(
      "-----BEGIN OPENSSH PRIVATE KEY-----\n",
    ),
  );
  assert(
    deterministic.privateKeyPem.endsWith("-----END OPENSSH PRIVATE KEY-----\n"),
  );
  assert(deterministic.publicKey.startsWith("ssh-ed25519 "));
  assert(deterministic.publicKey.endsWith(" otk-test"));

  const generated = await generateEphemeralEd25519HostKey("otk-f-12345678");
  assert(generated.privateKeyPem.includes("BEGIN OPENSSH PRIVATE KEY"));
  assert(generated.publicKey.startsWith("ssh-ed25519 "));

  // Verify the generated OpenSSH private key is genuinely accepted by ssh-keygen when available.
  const tmpDir = await Deno.makeTempDir({ prefix: "otk-do-keygen-" });
  try {
    const privPath = join(tmpDir, "id_ed25519");
    await Deno.writeTextFile(privPath, generated.privateKeyPem, {
      mode: 0o600,
    });
    await Deno.chmod(privPath, 0o600);
    try {
      const check = await new Deno.Command("ssh-keygen", {
        args: ["-y", "-f", privPath],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assertEquals(check.code, 0, dec.decode(check.stderr));
      const derivedPub = dec.decode(check.stdout).trim();
      const [genType, genBlob] = generated.publicKey.split(/\s+/);
      const [derType, derBlob] = derivedPub.split(/\s+/);
      assertEquals(derType, genType);
      assertEquals(derBlob, genBlob);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }

  assertEquals(
    formatKnownHostsLine("198.51.100.7", generated.publicKey),
    `198.51.100.7 ${generated.publicKey.split(/\s+/).slice(0, 2).join(" ")}\n`,
  );
  assertEquals(
    formatKnownHostsLine("198.51.100.7", generated.publicKey, 2222),
    `[198.51.100.7]:2222 ${
      generated.publicKey.split(/\s+/).slice(0, 2).join(" ")
    }\n`,
  );

  const cloudInit = buildCloudInitUserData({
    sshUser: "tester",
    workspace: "/home/tester/work",
    hostKey: generated,
    cloudInitExtra:
      "#cloud-config\npackage_update: false\nruncmd:\n  - echo extra-done\n",
  });
  assert(cloudInit.startsWith("#cloud-config\n"));
  assert(cloudInit.includes("ssh_keys:\n  ed25519_private: |\n"));
  assert(cloudInit.includes("ed25519_public:"));
  assert(cloudInit.includes("/home/tester/work"));
  assert(cloudInit.includes("/home/tester/work/tmp"));
  assert(cloudInit.includes("echo extra-done"));
  assert(cloudInit.includes("package_update: false"));
  // Merged cleanly into a single top-level `runcmd:` block.
  assertEquals(cloudInit.match(/^runcmd:/gm)?.length, 1);
});

Deno.test("digitalocean static mode: status, start/stop, public vs private IPv4, exec/sync/pull, and token redaction", async () => {
  const secretToken = "dop_v1_secret_token_never_leak_998877";
  const actions: Array<{ dropletId: number; type: string }> = [];
  const droplets = new Map<number, DigitalOceanDroplet>([
    [
      5001,
      {
        id: 5001,
        name: "static-dual",
        status: "active",
        networks: {
          v4: [
            { ip_address: "10.124.0.42", type: "private" },
            { ip_address: "203.0.113.42", type: "public" },
          ],
        },
      },
    ],
    [
      5002,
      {
        id: 5002,
        name: "static-off",
        status: "off",
        networks: { v4: [{ ip_address: "203.0.113.43", type: "public" }] },
      },
    ],
    [
      5003,
      {
        id: 5003,
        name: "static-new",
        status: "new",
        networks: { v4: [] },
      },
    ],
  ]);

  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      const auth = req.headers.get("authorization");
      if (auth !== `Bearer ${secretToken}`) {
        return Response.json(
          { message: `Unauthorized token ${secretToken}` },
          { status: 401 },
        );
      }
      const url = new URL(req.url);
      const actionMatch = /^\/v2\/droplets\/(\d+)\/actions$/.exec(url.pathname);
      if (req.method === "POST" && actionMatch) {
        const id = Number(actionMatch[1]);
        const body = await req.json() as { type: string };
        actions.push({ dropletId: id, type: body.type });
        const d = droplets.get(id);
        if (d) {
          droplets.set(id, {
            ...d,
            status: body.type === "power_on" ? "active" : "off",
          });
        }
        return Response.json({
          action: { id: 901, status: "in-progress", type: body.type },
        });
      }
      const getMatch = /^\/v2\/droplets\/(\d+)$/.exec(url.pathname);
      if (req.method === "GET" && getMatch) {
        const id = Number(getMatch[1]);
        const d = droplets.get(id);
        if (!d) {
          return Response.json({ message: "Not Found" }, { status: 404 });
        }
        return Response.json({ droplet: d });
      }
      return Response.json({ message: "Unhandled" }, { status: 404 });
    },
  );

  const stateDir = await Deno.makeTempDir({ prefix: "otk-do-static-" });
  const sshCalls: string[][] = [];
  const pullPayload = enc.encode("artifact-bytes-do-static");
  const expectedPullSha = createHash("sha256").update(pullPayload).digest(
    "hex",
  );

  const fakeSsh: SshSpawner = (args, _opts): SshProcess => {
    sshCalls.push([...args]);
    const wrapped = args[args.length - 1] ?? "";
    const script = decodeRemotePosixScript(wrapped) ?? "";

    // Pull command (`exec cat -- ...`).
    if (script.startsWith("exec cat -- ")) {
      return {
        stdout: streamFromBytes(pullPayload),
        stderr: streamFromBytes(new Uint8Array(0)),
        status: Promise.resolve({ code: 0 }),
        kill() {},
      };
    }

    // Sync command (`tar -x ...`).
    if (script.includes("tar -x")) {
      const chunks: Uint8Array[] = [];
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const stdin = new WritableStream<Uint8Array>({
        write(chunk) {
          chunks.push(chunk);
        },
        close() {
          resolveDone();
        },
      });
      return {
        stdin,
        stdout: streamFromBytes(new Uint8Array(0)),
        stderr: streamFromBytes(new Uint8Array(0)),
        status: done.then(() => ({ code: 0 })),
        kill() {},
      };
    }

    // Exec command.
    const nonce = extractNonce(args);
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: streamFromBytes(enc.encode("hello-from-do\n")),
      stderr: streamFromBytes(enc.encode(`\nOTK-EXIT:${nonce}:0:\n`)),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };

  try {
    const apiBaseUrl = `http://127.0.0.1:${server.addr.port}/v2`;
    const knownHostsStore = new KnownHostsStore(stateDir);
    const provider = createDigitalOceanProvider({
      apiBaseUrl,
      ssh: fakeSsh,
      knownHostsStore,
      stateDir,
      resolveSecret: (ref) =>
        ref === "env:DIGITALOCEAN_ACCESS_TOKEN"
          ? Promise.resolve(secretToken)
          : Promise.resolve("wrong-token"),
    });

    // Status mapping + strict public vs private IPv4 selection.
    const publicTarget = makeTargetRecord("do-pub", {
      dropletId: 5001,
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      networkType: "public",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/do_ed25519",
    });
    assertEquals(await provider.status(publicTarget), {
      id: "do-pub",
      state: "running",
      workspace: "/home/tester/work",
      address: "203.0.113.42",
    });

    const privateTarget = makeTargetRecord("do-priv", {
      dropletId: 5001,
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      networkType: "private",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/do_ed25519",
    });
    assertEquals(await provider.status(privateTarget), {
      id: "do-priv",
      state: "running",
      workspace: "/home/tester/work",
      address: "10.124.0.42",
    });

    const offTarget = makeTargetRecord("do-off", {
      dropletId: 5002,
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      networkType: "public",
      sshUser: "tester",
      workspace: "/home/tester/work",
    });
    assertEquals(await provider.status(offTarget), {
      id: "do-off",
      state: "stopped",
      workspace: "/home/tester/work",
      address: "203.0.113.43",
    });

    const newTarget = makeTargetRecord("do-new", {
      dropletId: 5003,
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      networkType: "public",
      sshUser: "tester",
      workspace: "/home/tester/work",
    });
    assertEquals(await provider.status(newTarget), {
      id: "do-new",
      state: "starting",
      workspace: "/home/tester/work",
    });

    // Missing private IPv4 on public-only droplet must NOT fall back to public.
    const wrongNetTarget = makeTargetRecord("do-missing-priv", {
      dropletId: 5002,
      apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
      networkType: "private",
      sshUser: "tester",
      workspace: "/home/tester/work",
    });
    assertEquals((await provider.status(wrongNetTarget)).address, undefined);
    await assertRejects(
      async () => {
        for await (
          const _ of provider.exec(wrongNetTarget, { argv: ["echo", "hi"] })
        ) {
          // unreachable
        }
      },
      TargetError,
      "no private IPv4",
    );

    // Start & Stop droplet actions.
    await provider.start(offTarget);
    assertEquals(actions[0], { dropletId: 5002, type: "power_on" });
    assertEquals((await provider.status(offTarget)).state, "running");

    await provider.stop(offTarget);
    assertEquals(actions[1], { dropletId: 5002, type: "shutdown" });
    assertEquals((await provider.status(offTarget)).state, "stopped");

    // Exec via @otk/target-ssh-core targets the private VPC IPv4.
    const execEvents: TargetExecEvent[] = [];
    for await (
      const ev of provider.exec(privateTarget, { argv: ["echo", "hi"] })
    ) {
      execEvents.push(ev);
    }
    assertEquals(execEvents, [
      { t: "stdout", d: encodeBase64(enc.encode("hello-from-do\n")) },
      { t: "exit", code: 0 },
    ]);
    const lastExecArgs = sshCalls[sshCalls.length - 1];
    assert(lastExecArgs.includes("10.124.0.42"));
    assert(lastExecArgs.includes("-F"));
    assert(lastExecArgs.includes("/dev/null"));

    // Sync via @otk/target-ssh-core.
    const syncBytes = enc.encode("fake-tar-payload");
    const syncResult = await provider.sync(publicTarget, {
      subdir: "app",
      stream: streamFromBytes(syncBytes),
    });
    assertEquals(syncResult, {
      bytes: syncBytes.byteLength,
      destination: "/home/tester/work/app",
    });
    assert(sshCalls[sshCalls.length - 1].includes("203.0.113.42"));

    // Pull via @otk/target-ssh-core with SHA-256 verification.
    const pullEvents: TargetPullEvent[] = [];
    for await (
      const ev of provider.pull(publicTarget, {
        path: "/home/tester/work/out.bin",
      })
    ) {
      pullEvents.push(ev);
    }
    assertEquals(pullEvents, [
      { t: "data", d: encodeBase64(pullPayload) },
      { t: "end", sha256: expectedPullSha, size: pullPayload.byteLength },
    ]);

    // Auth error never leaks token.
    const badAuthTarget = makeTargetRecord("do-bad", {
      dropletId: 5001,
      apiTokenRef: "env:DO_API_TOKEN",
      networkType: "public",
      sshUser: "tester",
      workspace: "/home/tester/work",
    });
    const authErr = await assertRejects(
      () => provider.status(badAuthTarget),
      TargetError,
    );
    assertEquals(authErr.code, "do_auth_failed");
    assert(!authErr.message.includes(secretToken));
    assert(!authErr.safeMessage.includes(secretToken));
  } finally {
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});

Deno.test("digitalocean pool.fork checkpoints droplet destroyMeta unconditionally for non-volume forks", async () => {
  const secretToken = "dop_v1_checkpoint_test_token";
  const dropletId = 700_123;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (req) => {
      if (req.headers.get("authorization") !== `Bearer ${secretToken}`) {
        return Response.json({ message: "Unauthorized" }, { status: 401 });
      }
      const url = new URL(req.url);
      if (req.method === "POST" && url.pathname === "/v2/droplets") {
        await req.json();
        return Response.json({
          droplet: {
            id: dropletId,
            name: "otk-fork-checkpoint",
            status: "active",
            networks: {
              v4: [{ ip_address: "203.0.113.77", type: "public" }],
            },
          },
        });
      }
      if (
        req.method === "GET" && url.pathname === `/v2/droplets/${dropletId}`
      ) {
        return Response.json({
          droplet: {
            id: dropletId,
            name: "otk-fork-checkpoint",
            status: "active",
            networks: {
              v4: [{ ip_address: "203.0.113.77", type: "public" }],
            },
          },
        });
      }
      return Response.json({ message: "Unhandled" }, { status: 404 });
    },
  );

  const stateDir = await Deno.makeTempDir({ prefix: "otk-do-checkpoint-" });
  const fakeSsh: SshSpawner = (args): SshProcess => {
    const nonce = extractNonce(args);
    return {
      stdin: new WritableStream<Uint8Array>(),
      stdout: streamFromBytes(new Uint8Array(0)),
      stderr: streamFromBytes(enc.encode(`\nOTK-EXIT:${nonce}:0:\n`)),
      status: Promise.resolve({ code: 0 }),
      kill() {},
    };
  };

  try {
    const provider = createDigitalOceanProvider({
      apiBaseUrl: `http://127.0.0.1:${server.addr.port}/v2`,
      ssh: fakeSsh,
      knownHostsStore: new KnownHostsStore(stateDir),
      stateDir,
      resolveSecret: () => Promise.resolve(secretToken),
      readyPollIntervalMs: 5,
    });

    const poolRecord = makeTargetRecord("do-pool-plain", {
      apiTokenRef: "env:DO_API_TOKEN",
      image: "ubuntu-24-04-x64",
      size: "s-4vcpu-8gb",
      region: "sfo3",
      sshUser: "tester",
      workspace: "/home/tester/work",
      sshKeyPath: "/home/user/.ssh/do_ed25519",
      sshKeyIds: "445566",
      maxInstances: 2,
      maxTtlHours: 2,
      networkType: "public",
    }, "pool");

    const checkpoints: Array<[string, Record<string, unknown>]> = [];
    const result = await provider.pool!.fork(poolRecord, {
      instanceID: "f-plain-01",
      installID: "install-test",
      ttlExpiresAt: Date.now() + 3_600_000,
      recordDestroyMeta: (ref, meta) => checkpoints.push([ref, { ...meta }]),
    });

    assertEquals(result.externalRef, String(dropletId));
    assertEquals(checkpoints.length, 1);
    assertEquals(checkpoints[0][0], String(dropletId));
    assertEquals(checkpoints[0][1], {
      provider: "digitalocean",
      instanceID: "f-plain-01",
      installID: "install-test",
      apiTokenRef: "env:DO_API_TOKEN",
      region: "sfo3",
      dropletId,
    });
  } finally {
    await server.shutdown();
    await Deno.remove(stateDir, { recursive: true });
  }
});
