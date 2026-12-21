// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { TargetError } from "@otk/target-contract";
import { parse } from "yaml";
import {
  buildCloudInitUserData,
  defaultResolveDigitalOceanSecret,
  DigitalOceanApiClient,
  generateEphemeralEd25519HostKey,
  validateDigitalOceanPoolConfig,
} from "../mod.ts";

const token = "dop_v1_unit_test_token_crossing_the_output_boundary";
const droplet = { id: 123, name: "test", status: "active", tags: [] };
const apiBaseUrl = "https://example.test/v2";

Deno.test("DO API redacts a token spanning the error output limit", async () => {
  const prefix = "x".repeat(235);
  const api = new DigitalOceanApiClient({
    fetchFn: () =>
      Promise.resolve(
        Response.json({ message: `${prefix}${token}` }, { status: 422 }),
      ),
  });
  const error = await assertRejects(
    () => api.getDroplet(token, 123),
    TargetError,
  );
  assertEquals(error.safeMessage, `${prefix}[reda`);
});

for (const operation of ["create", "shutdown"] as const) {
  Deno.test(`DO API does not replay an ambiguous ${operation} POST`, async () => {
    let posts = 0;
    const api = new DigitalOceanApiClient({
      fetchFn: () => {
        const response = ++posts === 1
          ? new Response(null, { status: 502 })
          : Response.json({
            droplet,
            action: { id: 555, status: "completed" },
          });
        return Promise.resolve(response);
      },
      sleep: () => Promise.resolve(),
    });
    const error = await assertRejects(
      () =>
        operation === "create"
          ? api.createDroplet(token, {
            name: "test",
            region: "nyc1",
            size: "s-4vcpu-8gb",
            image: "ubuntu-24-04-x64",
            ssh_keys: [1],
            tags: [],
            user_data: "",
          })
          : api.runDropletAction(token, 123, "shutdown"),
      TargetError,
    );
    assertEquals(error.code, "do_api_error");
    assertEquals(posts, 1);
  });
}

const secondPage = `${apiBaseUrl}/droplets?page=2`;
const inventoryCases: Record<string, () => Response> = {
  "invalid JSON": () => new Response("{"),
  "unreadable body": () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error("connection interrupted"));
        },
      }),
    ),
  "missing droplets": () => Response.json({}),
  "invalid droplet": () => Response.json({ droplets: [{ id: -1 }] }),
  "missing ownership tags": () =>
    Response.json({ droplets: [{ ...droplet, tags: undefined }] }),
  "invalid tags": () =>
    Response.json({ droplets: [{ ...droplet, tags: "otk-install-test" }] }),
  "invalid links container": () =>
    Response.json({ droplets: [], links: { pages: "not a map" } }),
  "invalid next link": () =>
    Response.json({ droplets: [], links: { pages: { next: 42 } } }),
  "unparseable next link": () =>
    Response.json({ droplets: [], links: { pages: { next: "not a URL" } } }),
  "cross-origin next link": () =>
    Response.json({
      droplets: [],
      links: { pages: { next: "https://elsewhere.test/v2/droplets?page=3" } },
    }),
};

for (const [issue, invalidPage] of Object.entries(inventoryCases)) {
  Deno.test(`DO API rejects a partial inventory: ${issue}`, async () => {
    const api = new DigitalOceanApiClient({
      apiBaseUrl,
      fetchFn: (url) =>
        Promise.resolve(
          String(url) === secondPage ? invalidPage() : Response.json({
            droplets: [droplet],
            links: { pages: { next: secondPage } },
          }),
        ),
    });
    await assertRejects(
      () => api.listDropletsByTag(token, "test"),
      TargetError,
    );
  });
}

Deno.test("DO API preserves abort errors from the inventory response body", async () => {
  const controller = new AbortController();
  const api = new DigitalOceanApiClient({
    fetchFn: () =>
      Promise.resolve(
        new Response(
          new ReadableStream({
            pull(stream) {
              controller.abort();
              stream.error(controller.signal.reason);
            },
          }),
        ),
      ),
  });
  const error = await assertRejects(
    () => api.listDropletsByTag(token, "test", controller.signal),
    DOMException,
  );
  assertEquals(error.name, "AbortError");
});

Deno.test("DO API rejects truncated inventory but accepts a final page at the limit", async () => {
  let finalPage = 26;
  let page = 0;
  const api = new DigitalOceanApiClient({
    apiBaseUrl,
    fetchFn: () => {
      page++;
      return Promise.resolve(Response.json({
        droplets: [{ ...droplet, id: page }],
        links: page < finalPage
          ? { pages: { next: `${apiBaseUrl}/droplets?page=${page + 1}` } }
          : { pages: { first: `${apiBaseUrl}/droplets?page=1` } },
      }));
    },
  });
  await assertRejects(() => api.listDropletsByTag(token, "test"), TargetError);
  assertEquals(page, 25);

  page = 0;
  finalPage = 25;
  assertEquals((await api.listDropletsByTag(token, "test")).length, 25);
});

for (const stage of ["lstat", "fd"] as const) {
  Deno.test(`DO secret files reject an unreported ${stage} mode`, async () => {
    const secretsDir = await Deno.makeTempDir();
    const path = join(secretsDir, "token");
    const lstat = Deno.lstat;
    const fdStat = Deno.FsFile.prototype.stat;
    try {
      await Deno.writeTextFile(path, "test-token", { mode: 0o600 });
      if (stage === "lstat") {
        Deno.lstat = async (candidate) => {
          const stat = await lstat(candidate);
          return candidate === path ? { ...stat, mode: null } : stat;
        };
      } else {
        Deno.FsFile.prototype.stat = async function () {
          return { ...await fdStat.call(this), mode: null };
        };
      }
      const error = await assertRejects(
        () => defaultResolveDigitalOceanSecret("file:token", { secretsDir }),
        TargetError,
      );
      assertEquals(error.code, "secret_insecure_permissions");
    } finally {
      Deno.lstat = lstat;
      Deno.FsFile.prototype.stat = fdStat;
      await Deno.remove(secretsDir, { recursive: true });
    }
  });
}

Deno.test("DO cloud-init merges YAML command lists regardless of indentation", async () => {
  const hostKey = await generateEphemeralEd25519HostKey();
  for (
    const extra of [
      "runcmd:\n- echo continue\n- [echo, second]\npackage_update: false",
      "runcmd:\n  - echo continue\n  - [echo, second]\npackage_update: false",
    ]
  ) {
    const config = parse(buildCloudInitUserData({
      sshUser: "tester",
      workspace: "/home/tester/work",
      hostKey,
      cloudInitExtra: extra,
    }));
    assertEquals(config.runcmd.slice(-2), ["echo continue", [
      "echo",
      "second",
    ]]);
    assertEquals(config.package_update, false);
  }
});

Deno.test("DO cloud-init sets up a fresh Ubuntu SSH user and its metadata login keys before granting workspace access", async () => {
  const pool = validateDigitalOceanPoolConfig({
    apiTokenRef: "env:DIGITALOCEAN_ACCESS_TOKEN",
    image: "ubuntu-24-04-x64",
    region: "nyc1",
    sshKeyIds: "42",
    sshKeyPath: "/home/user/.ssh/do_ed25519",
    workspace: "/home/tester/work",
  });
  const hostKey = await generateEphemeralEd25519HostKey();
  const config = parse(buildCloudInitUserData({ ...pool, hostKey }));
  const setup = config.runcmd[0] as string;
  assertEquals(pool.sshUser, "tester");
  assert(setup.includes("useradd") && setup.includes("'tester'"));
  const keys = setup.indexOf("/metadata/v1/public-keys");
  const workspace = setup.indexOf("mkdir -p -- '/home/tester/work'");
  assert(keys >= 0 && workspace > keys);
});

Deno.test("DO cloud-init installs the metadata guard before operator boot commands and checks it before login keys", async () => {
  const hostKey = await generateEphemeralEd25519HostKey();
  const config = parse(buildCloudInitUserData({
    sshUser: "builder",
    workspace: "/home/builder/work",
    hostKey,
    cloudInitExtra: "bootcmd:\n- echo custom-boot\nusers: [default, builder]",
  }));
  assertEquals(config.ssh_keys.ed25519_public, hostKey.publicKey);
  assertEquals(config.users, ["default", "builder"]);
  assertEquals(config.bootcmd[1], "echo custom-boot");
  const guard = config.bootcmd[0] as string;
  assert(guard.includes("-I OUTPUT 1"));
  assert(guard.includes("169.254.169.254"));
  assert(guard.includes("! --uid-owner 0 -j REJECT"));
  const setup = config.runcmd[0] as string;
  assert(setup.indexOf("-C OUTPUT") >= 0);
  assert(
    setup.indexOf("-C OUTPUT") < setup.indexOf("/metadata/v1/public-keys"),
  );
});
