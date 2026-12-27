// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { type Harness, HarnessError } from "@otk/harness";
import type { ServerFrame, SigningFrame } from "@otk/protocol";
import { fingerprint, verifySshSignature } from "@otk/signing";
import {
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  projectsMigrations,
  signingMigrations,
  SigningStore,
} from "@otk/store";
import { ProjectPrograms } from "../../../core/features/programs.ts";
import {
  defaultSigningSources,
  SigningHolder,
} from "../../../core/features/signing-holder.ts";
import {
  defaultSigningScope,
  SigningPolicy,
} from "../../../core/features/signing-policy.ts";
import { SigningFeature } from "../../../core/features/signing.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";

function concat(...fields: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(
    fields.reduce((n, field) => n + field.length, 0),
  );
  let offset = 0;
  for (const field of fields) {
    result.set(field, offset);
    offset += field.length;
  }
  return result;
}

function sshString(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return concat(length, bytes);
}

function preimage(namespace = "git", hash = "sha512", size = 64) {
  const encoder = new TextEncoder();
  return concat(
    encoder.encode("SSHSIG"),
    sshString(encoder.encode(namespace)),
    sshString(new Uint8Array()),
    sshString(encoder.encode(hash)),
    sshString(new Uint8Array(size)),
  );
}

function userauth(key: Uint8Array, serverKey?: Uint8Array) {
  const text = new TextEncoder();
  const method = serverKey
    ? "publickey-hostbound-v00@openssh.com"
    : "publickey";
  return concat(
    sshString(new Uint8Array(32)),
    Uint8Array.of(50),
    sshString(text.encode("git")),
    sshString(text.encode("ssh-connection")),
    sshString(text.encode(method)),
    Uint8Array.of(1),
    sshString(text.encode("ssh-ed25519")),
    sshString(key),
    ...(serverKey ? [sshString(serverKey)] : []),
  );
}

async function fakeKey() {
  const text = new TextEncoder();
  const type = sshString(text.encode("ssh-ed25519"));
  const pair = await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ]);
  const publicKey = concat(
    type,
    sshString(
      new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    ),
  );
  async function sign(data: Uint8Array): Promise<Uint8Array> {
    return concat(
      type,
      sshString(
        new Uint8Array(
          await crypto.subtle.sign(
            "Ed25519",
            pair.privateKey,
            new Uint8Array(data),
          ),
        ),
      ),
    );
  }
  return { publicKey, sign };
}

Deno.test("defaultSigningSources offers only the process agent and present 1Password socket", async () => {
  const path = "/guest/home/.1password/agent.sock";
  const seen: string[] = [];
  function present(candidate: string) {
    seen.push(candidate);
    return Promise.resolve(candidate === path);
  }
  assertEquals(
    (await defaultSigningSources(
      { HOME: "/guest/home", SSH_AUTH_SOCK: path },
      present,
    )).map(({ path }) => path),
    [path],
  );
  assertEquals(
    (await defaultSigningSources({
      HOME: "/guest/other",
      SSH_AUTH_SOCK: "/guest/native.sock",
    }, present)).map(({ path }) => path),
    ["/guest/native.sock"],
  );
  assertEquals(
    await defaultSigningSources(
      { HOME: "relative", SSH_AUTH_SOCK: "relative" },
      present,
    ),
    [],
  );
  assertEquals(seen, [path, "/guest/other/.1password/agent.sock"]);
});

Deno.test("signing RPCs publish revisioned policy, holder rejects unsafe or withdrawn requests", async () => {
  const dir = await Deno.makeTempDir({ prefix: "signing-core-" });
  const db = new OtkDb(dir, [
    projectsMigrations,
    programsMigrations,
    signingMigrations,
  ], { busyms: 5000 });
  const store = new SigningStore(db);
  const programStore = new ProgramStore(db, store);
  const order = new ProjectOrderStore(
    db,
    (_user, retired, survivor, tx) => feature.merge(retired, survivor, tx),
  );
  const user = "local";
  const programs = new ProjectPrograms(programStore, order, {
    owner: () => undefined,
  });
  const a = order.create(user, "/a"), b = order.create(user, "/b");
  const named = programStore.create(user, "named");
  order.attach(user, "/worktree", a);
  programStore.assign(user, a, named);
  const agent = await fakeKey();
  const other = await fakeKey();
  const offered = {
    id: "unit",
    kind: "agent-socket",
    path: "/guest/socket",
    label: "Unit",
  } as const;
  const ref = {
    holderID: store.installation(),
    fingerprint: await fingerprint(agent.publicKey),
  };
  let online = true;
  let calls = 0;
  let reply = agent.sign;
  function mockAgent(path: string) {
    assertEquals(path, offered.path);
    return {
      async identities() {
        if (!online) throw new Error("offline");
        return await Promise.resolve([
          { keyBlob: agent.publicKey, comment: "guest-only" },
          { keyBlob: Uint8Array.of(0), comment: "unsupported" },
        ]);
      },
      sign(key: Uint8Array, data: Uint8Array) {
        calls++;
        assertEquals(key, agent.publicKey);
        return online ? reply(data) : Promise.reject(new Error("offline"));
      },
    };
  }
  const holder = new SigningHolder(
    store,
    () => Promise.resolve([offered]),
    mockAgent,
  );
  const policy = new SigningPolicy(store, programs);
  const feature = new SigningFeature(holder, policy, () => user);
  const rpc = new RpcRegistry({ capabilities: {} } as Harness, db);
  feature.register(rpc);
  const frames: ServerFrame[] = [];
  feature.listen((frame) => frames.push(frame));
  const project = { kind: "project", id: a } as const;
  const program = { kind: "program", id: named } as const;
  const volunteer = {
    sourceID: offered.id,
    fingerprint: ref.fingerprint,
    volunteered: true,
  };
  try {
    assertEquals(feature.snapshot().pool, []);
    await assertRejects(
      () => holder.sign(ref, preimage(), 0),
      Error,
      "not volunteered",
    );
    await assertRejects(
      () => rpc.dispatch("signing.volunteer", volunteer),
      Error,
      "not discovered",
    );
    assertEquals(
      (await rpc.dispatch("signing.state", {}) as SigningFrame).keys.length,
      1,
    );
    assertEquals(store.keys(), []);
    const host = {
      alias: "aur-work",
      hostname: "aur.example",
      user: "aur",
      fingerprint: ref.fingerprint,
    };
    await assertRejects(
      () => rpc.dispatch("signing.sshHosts.upsert", host),
      HarnessError,
      "volunteered",
    );
    await assertRejects(
      () => rpc.dispatch("signing.set", { scope: project, key: ref }),
      Error,
      "not in the pool",
    );
    const saved = await rpc.dispatch("signing.volunteer", volunteer);
    assertEquals(saved, { revision: feature.snapshot().revision });
    assertEquals(
      feature.snapshot().pool.map(({ fingerprint }) => fingerprint),
      [ref.fingerprint],
    );
    for (
      const [field, values] of Object.entries({
        alias: [
          "",
          "-option",
          "user@host",
          "two words",
          "a".repeat(129),
          "a\n",
        ],
        hostname: ["-option", "two words", "user@host", "a".repeat(254)],
        user: ["-option", "two words", "a".repeat(65)],
        port: [0, 1.5, 65536, "22", null],
        fingerprint: ["wrong", `SHA256:${"A".repeat(43)}`],
      })
    ) {
      for (const value of values) {
        const rejected = await assertRejects(
          () =>
            rpc.dispatch("signing.sshHosts.upsert", {
              ...host,
              [field]: value,
            }),
          HarnessError,
        );
        assertEquals(rejected.code, "params");
      }
    }
    assertEquals(feature.snapshot().sshHosts, []);
    const aliasSaved = await rpc.dispatch("signing.sshHosts.upsert", {
      ...host,
      alias: " aur-work ",
    });
    const aliasFrame = feature.snapshot();
    assertEquals(aliasSaved, { revision: aliasFrame.revision });
    assertEquals(aliasFrame.sshHosts, [{ ...host, port: 22 }]);
    assertEquals(feature.sshHost(host.alias), { ...host, port: 22 });
    assert(frames.includes(aliasFrame));
    await assertRejects(
      () => rpc.dispatch("signing.sshHosts.remove", { alias: "--invalid" }),
      HarnessError,
      "Invalid SSH host alias",
    );
    const aliasRemoved = await rpc.dispatch("signing.sshHosts.remove", {
      alias: host.alias,
    });
    const removedFrame = feature.snapshot();
    assertEquals(aliasRemoved, { revision: removedFrame.revision });
    assertEquals(removedFrame.sshHosts, []);
    assertEquals(feature.sshHost(host.alias), undefined);
    assert(frames.includes(removedFrame));
    await assertRejects(
      () =>
        rpc.dispatch("signing.set", {
          scope: { kind: "project", id: "missing" },
          key: ref,
        }),
      Error,
      "Unknown project",
    );
    await assertRejects(
      () =>
        rpc.dispatch("signing.set", {
          scope: { kind: "other", id: "other" },
          key: ref,
        }),
      Error,
      "Expected a signing scope",
    );
    await assertRejects(
      () =>
        rpc.dispatch("signing.volunteer", { ...volunteer, volunteered: "yes" }),
      Error,
      "boolean",
    );
    await rpc.dispatch("signing.set", { scope: defaultSigningScope, key: ref });
    await rpc.dispatch("signing.set", { scope: program, key: ref });
    assertEquals(policy.desired(user, { directory: "/worktree" }), {
      key: ref,
      source: program,
    });
    const selected = await rpc.dispatch("signing.set", {
      scope: project,
      key: ref,
    });
    const selectedFrame = feature.snapshot();
    assertEquals(selected, { revision: selectedFrame.revision });
    assertEquals(
      selectedFrame.policy.find(({ scope }) => scope.id === a)?.desired,
      { key: ref, source: project },
    );
    assert(frames.includes(selectedFrame));
    await assertRejects(
      () => holder.sign(ref, preimage("file", "sha256", 32), 0),
      Error,
      "namespace",
    );
    await assertRejects(() => holder.sign(ref, preimage(), 2), Error, "flags");
    await assertRejects(
      () => holder.sign({ ...ref, holderID: "different" }, preimage(), 0),
      Error,
      "not volunteered",
    );
    assertEquals(calls, 0);
    for (
      const data of [
        userauth(agent.publicKey),
        userauth(agent.publicKey, other.publicKey),
      ]
    ) {
      await assertRejects(() => holder.sign(ref, data, 0), Error, "SSHSIG");
      const signature = await holder.sign(ref, data, 0, "ssh-userauth");
      assert(await verifySshSignature(agent.publicKey, data, signature));
    }
    await assertRejects(
      () => holder.sign(ref, preimage(), 0, "ssh-userauth"),
      Error,
      "SSH userauth",
    );
    await assertRejects(
      () =>
        feature.sign(
          { ...ref, holderID: "peer" },
          userauth(agent.publicKey),
          0,
          "ssh-userauth",
        ),
      Error,
      "SSH transport auth requires a key held on this OTK instance",
    );
    const sign = () => holder.sign(ref, preimage(), 0);
    assert(await verifySshSignature(agent.publicKey, preimage(), await sign()));
    reply = other.sign;
    await assertRejects(sign, Error, "invalid signature");
    online = false;
    assertEquals(
      (await rpc.dispatch("signing.state", {}) as SigningFrame).pool[0].online,
      false,
    );
    await assertRejects(sign, Error, "offline");
    assertEquals(policy.desired(user, { directory: "/a" }), {
      key: ref,
      source: project,
    });
    online = true;
    const approving = Promise.withResolvers<Uint8Array>();
    reply = () => approving.promise;
    const pending = sign();
    await rpc.dispatch("signing.volunteer", {
      ...volunteer,
      volunteered: false,
    });
    approving.resolve(await agent.sign(preimage()));
    await assertRejects(() => pending, Error, "withdrawn while signing");
    assertEquals(feature.snapshot().pool, []);
    const projectB = { kind: "project", id: b } as const;
    store.setPolicy(projectB, { ...ref, fingerprint: "kept" });
    order.attach(user, "/worktree", b);
    order.attach(user, "/a", b);
    assertEquals(store.policy(project), undefined);
    assertEquals(store.policy(projectB)?.fingerprint, "kept");
    assertEquals(frames.find((frame) => frame.t === "signing.conflict"), {
      t: "signing.conflict",
      survivor: b,
      retired: a,
      kept: { ...ref, fingerprint: "kept" },
      discarded: ref,
    });
    await rpc.dispatch("signing.set", { scope: projectB, key: "inherit" });
    assertEquals(policy.desired(user, { directory: "/a" }), {
      key: ref,
      source: defaultSigningScope,
    });
  } finally {
    feature.close();
    programs.close();
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
