// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SigningFrame } from "@otk/protocol";
import {
  bindProjectSigning,
  createSigning,
  signingPickerSelection,
} from "../signing.ts";

const program = { kind: "program", id: "p" } as const;
const project = { kind: "project", id: "j" } as const;
const fallback = { kind: "default", id: "" } as const;
const local = { holderID: "local", fingerprint: "SHA256:key" };
const remote = { holderID: "remote", fingerprint: "SHA256:key" };

Deno.test("signing membership and default edits always yield a complete policy", () => {
  const value = JSON.stringify([remote.holderID, remote.fingerprint]);
  const pool = [local, remote];
  const allowed = [local, remote];
  assertEquals(signingPickerSelection(local, pool, value), undefined);
  assertEquals(
    signingPickerSelection(local, pool, { key: value, checked: true }),
    { ...local, allowed },
  );
  assertEquals(signingPickerSelection({ ...local, allowed }, pool, value), {
    ...remote,
    allowed,
  });
  assertEquals(
    signingPickerSelection({ ...remote, allowed }, pool, {
      key: value,
      checked: false,
    }),
    local,
  );
  assertEquals(
    signingPickerSelection(remote, pool, { key: value, checked: false }),
    "inherit",
  );
});

function frame(revision = 1): SigningFrame {
  return {
    t: "signing",
    revision,
    installation: { id: "local", label: "Laptop" },
    sources: [{
      id: "agent",
      label: "SSH_AUTH_SOCK",
      path: "/fixture/agent.sock",
      status: "online",
      kind: "agent-socket",
    }],
    keys: [{
      label: "Local key",
      fingerprint: local.fingerprint,
      publicKey: "public",
      sourceID: "agent",
      online: true,
      volunteered: true,
    }],
    pool: [
      { ...local, label: "Local key", publicKey: "public", online: true },
      {
        ...remote,
        label: "Remote key",
        publicKey: "public",
        holderLabel: "Server",
        online: true,
      },
    ],
    peers: [{
      id: "remote",
      label: "Server",
      address: "server:4310",
      lastSeen: 1,
      online: true,
    }],
    policy: [
      {
        scope: fallback,
        setting: local,
        desired: { key: local, source: fallback },
      },
      {
        scope: program,
        setting: remote,
        desired: { key: remote, source: program },
      },
      {
        scope: project,
        setting: "inherit",
        desired: { key: remote, source: program },
      },
    ],
  };
}

Deno.test("Signing projects holder-aware options and authoritative provenance", function signingProjection() {
  const signing = createSigning({
    connected: () => true,
    programLabel: () => "Work",
  });
  signing.receive(frame());
  const picker = signing.picker(project)!;
  assertEquals(picker.options.map((item) => item.label), [
    "Inherit",
    "Local key",
    "Remote key",
  ]);
  assertEquals(new Set(picker.options.map((item) => item.value)).size, 3);
  assertEquals(picker.effective, "Remote key");
  assertEquals(picker.provenance, "In effect: Program Work");
  assertEquals(picker.inlineDetail, "Remote key · In effect: Program Work");
  assertEquals(signing.settings!.pool.map((key) => key.holder), [
    "Laptop",
    "Server",
  ]);
  assertEquals(signing.settings!.sources[0].keys[0].checked, true);
  const later = frame(2);
  later.pool = [];
  signing.receive(later);
  signing.receive(frame());
  assertEquals(
    signing.picker(project)?.effective,
    "Unavailable key (SHA256:key)",
  );
  assertEquals(
    signing.picker(program)?.options.find((item) =>
      item.value === picker.options[2].value
    )?.unavailable,
    "This key is no longer in the pool",
  );
});

Deno.test("Signing shows a captured key request until its revision is published", async function signingPublication() {
  const receipt = Promise.withResolvers<{ revision: number }>();
  const calls: unknown[] = [];
  const signing = createSigning({
    connected: () => true,
    programLabel: () => "Work",
    save: function save(change) {
      calls.push(change);
      assertEquals(signing.picker(project)?.pending, true);
      assertEquals(
        signing.picker(project)?.inlineDetail,
        "Saving signing key...",
      );
      return receipt.promise;
    },
  });
  signing.receive(frame());
  const option = signing.picker(project)!.options[1].value;
  const save = signing.set(project, option);
  assertEquals(calls, [{ scope: project, key: local }]);
  assertEquals(signing.picker(project)?.value, option);
  assertEquals(signing.picker(project)?.effective, "Remote key");
  receipt.resolve({ revision: 2 });
  await receipt.promise;
  assertEquals(signing.picker(project)?.pending, true);
  const later = frame(2);
  later.policy[2] = {
    scope: project,
    setting: local,
    desired: { key: local, source: project },
  };
  signing.receive(later);
  await save;
  assertEquals(signing.picker(project)?.pending, false);
  assertEquals(signing.picker(project)?.provenance, "In effect: This project");
});

Deno.test("Signing keeps exact toggle and peer intents separate from the pool", async function signingSettingsIntents() {
  const response = Promise.withResolvers<{ revision: number }>();
  const calls: unknown[] = [];
  const signing = createSigning({
    connected: () => true,
    programLabel: () => undefined,
    volunteer: function volunteer(input) {
      calls.push(input);
      return response.promise;
    },
    add: function add(input) {
      calls.push(input);
      return response.promise;
    },
    remove: function remove(input) {
      calls.push(input);
      return response.promise;
    },
    accept: function accept(input) {
      calls.push(input);
      return response.promise;
    },
  });
  signing.receive(frame());
  signing.editAddress(" desk:4310 ");
  const updates = [
    signing.volunteer("agent", local.fingerprint, false),
    signing.add(),
    signing.remove("remote"),
    signing.accept(true),
  ];
  assertEquals(calls, [
    { sourceID: "agent", fingerprint: local.fingerprint, volunteered: false },
    { address: "desk:4310" },
    { id: "remote" },
    { accept: true },
  ]);
  assertEquals(signing.settings!.sources[0].keys[0].checked, false);
  assertEquals(signing.settings!.pool.length, 2);
  assertEquals(signing.settings!.peers[0].pending, true);
  assertEquals(signing.settings!.accept.checked, true);
  assertEquals(signing.adding, true);
  signing.editAddress("next:4310");
  const later = frame(2);
  later.keys[0].volunteered = false;
  later.pool = [];
  later.peers = [];
  later.acceptPeers = true;
  signing.receive(later);
  response.resolve({ revision: 2 });
  await Promise.all(updates);
  assertEquals(signing.adding, false);
  assertEquals(signing.address, "next:4310");
  assertEquals(signing.settings!.peers, []);
});

Deno.test("Signing keeps the published choice on rejection and never retargets an open project", async function signingRejected() {
  let live = project.id as string;
  let writes = 0;
  const signing = createSigning({
    connected: () => true,
    programLabel: () => "Work",
    save: async function reject() {
      writes++;
      await Promise.resolve();
      throw new Error("Key withdrawn");
    },
  });
  signing.receive(frame());
  const editor = bindProjectSigning(signing, project.id, () => live);
  const option = editor.picker!.options[1].value;
  await assertRejects(() => editor.pick(option)!, Error, "Key withdrawn");
  assertEquals(editor.picker?.pending, false);
  assertEquals(editor.picker?.value, "inherit");
  live = "replacement";
  assertEquals(editor.picker?.readonly, true);
  assertEquals(editor.pick(option), undefined);
  assertEquals(writes, 1);
});

Deno.test("Signing refresh joins discovery and distinguishes refusal from an empty pool", async function signingRefresh() {
  const read = Promise.withResolvers<SigningFrame>();
  let calls = 0;
  const signing = createSigning({
    connected: () => true,
    programLabel: () => undefined,
    read: function signState() {
      return ++calls === 1 ? read.promise : Promise.resolve(frame());
    },
  });
  const first = signing.refresh();
  assertEquals(signing.loading, true);
  await signing.refresh();
  assertEquals(calls, 1);
  read.reject(new Error("Unavailable"));
  await first;
  assertEquals(signing.failed, true);
  assertEquals(signing.settings, undefined);
  await signing.refresh();
  assertEquals(signing.failed, false);
  assertEquals(signing.settings?.label, "Laptop");
});

Deno.test("Signing owns the SSH host alias draft and settles it after the matching publication", async function () {
  const host = {
    alias: "aur-work",
    hostname: "aur.example",
    user: "aur",
    port: 22,
    fingerprint: local.fingerprint,
  };
  const response = Promise.withResolvers<{ revision: number }>();
  const writes: unknown[] = [];
  const signing = createSigning({
    connected: () => true,
    programLabel: () => undefined,
    upsertSshHost(input: typeof host) {
      writes.push(input);
      return response.promise;
    },
    removeSshHost(input: { alias: string }) {
      writes.push(input);
      return Promise.resolve({ revision: 3 });
    },
  });
  signing.receive({ ...frame(), sshHosts: [host] });
  assertEquals(signing.settings?.localVolunteeredKeys, [
    { fingerprint: local.fingerprint, label: "Local key", online: true },
  ]);
  signing.editSshHost(host.alias);
  assertEquals(signing.settings?.sshHostForm?.editing, host.alias);
  assertEquals(signing.settings?.sshHostForm?.draft.port, "22");
  signing.editSshHostField("alias", "cannot-rename");
  assertEquals(signing.settings?.sshHostForm?.draft.alias, host.alias);
  signing.editSshHostField("port", "2222");
  const saving = signing.saveSshHost();
  assertEquals(writes, [{ ...host, port: 2222 }]);
  assertEquals(signing.settings?.sshHosts[0].pending, true);
  assertEquals(signing.settings?.sshHosts[0].removing, false);
  assertEquals(signing.settings?.sshHosts[0].keyLabel, "Local key");
  response.resolve({ revision: 2 });
  await response.promise;
  assertEquals(signing.settings?.sshHostForm?.pending, true);
  assertEquals(signing.settings?.sshHosts[0].port, 22);
  signing.receive({ ...frame(2), sshHosts: [{ ...host, port: 2222 }] });
  await saving;
  assertEquals(signing.settings?.sshHostForm?.draft.port, "22");
  assertEquals(signing.settings?.sshHostForm?.editing, undefined);
  assertEquals(signing.settings?.sshHosts[0].port, 2222);
  assertEquals(
    signing.settings?.sshHosts[0].destination,
    "aur@aur.example:2222",
  );
  const removing = signing.removeSshHost(host.alias);
  assertEquals(writes.at(-1), { alias: host.alias });
  assertEquals(signing.settings?.sshHosts[0].pending, true);
  assertEquals(signing.settings?.sshHosts[0].removing, true);
  signing.receive({ ...frame(3), sshHosts: [] });
  await removing;
  assertEquals(signing.settings?.sshHosts, []);

  const unavailable = frame(4);
  unavailable.pool = [unavailable.pool[1]];
  unavailable.keys = [];
  signing.receive({ ...unavailable, sshHosts: [host] });
  assertEquals(signing.settings?.localVolunteeredKeys, []);
  assertEquals(signing.settings?.sshHosts[0].online, false);
  assertEquals(
    signing.settings?.sshHosts[0].keyLabel,
    `Unavailable key (${local.fingerprint})`,
  );
});

Deno.test("Signing retains the unsaved add draft while editing an SSH alias and on reload", function () {
  const ports = { connected: () => true, programLabel: () => undefined };
  const published = {
    ...frame(),
    sshHosts: [{
      alias: "existing",
      hostname: "aur.example",
      user: "aur",
      port: 22,
      fingerprint: local.fingerprint,
    }],
  };
  const signing = createSigning(ports);
  signing.receive(published);
  signing.editSshHostField("alias", "next");
  signing.editSshHost("existing");
  signing.editSshHostField("hostname", "changed.example");

  const restored = createSigning(ports);
  restored.sshHostReload.restore(
    JSON.parse(JSON.stringify(signing.sshHostReload.snapshot())),
  );
  restored.receive(published);
  assertEquals(restored.settings?.sshHostForm?.editing, "existing");
  assertEquals(
    restored.settings?.sshHostForm?.draft.hostname,
    "changed.example",
  );
  restored.cancelSshHostEdit();
  assertEquals(restored.settings?.sshHostForm?.draft.alias, "next");
  assertEquals(restored.settings?.sshHosts[0].hostname, "aur.example");
  restored.editSshHostField("alias", "existing");
  assertEquals(restored.settings?.sshHostForm?.duplicate, true);
  assertEquals(restored.settings?.sshHostForm?.canSave, false);
});
