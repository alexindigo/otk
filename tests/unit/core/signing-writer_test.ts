// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { fingerprint } from "@otk/signing";
import { requestReadProjections, SigningStore } from "@otk/store";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { SigningHolder } from "../../../core/features/signing-holder.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { projectSigningAcks } from "../../../core/storage/signing-commands.ts";
import { tempDir, test } from "../../support/resources.ts";
import { admitSigningChange } from "./fixtures/signing-receipt.ts";

test("peer configuration and receipt publish together after writer acknowledgement", async function acknowledgeSigningPeerConfig() {
  let publish: ReturnType<typeof projectSigningAcks>;
  const writer = await openApplicationDurableStore({
    statePath: await tempDir("signing-writer-"),
    busyms: 0,
    reads(queries) {
      const signing = new SigningStore(queries);
      publish = projectSigningAcks(signing);
      return { signing, requests: requestReadProjections(queries) };
    },
    apply(ack) {
      if (
        ack.name === "signing.peers.add" ||
        ack.name === "signing.peers.accept" ||
        ack.name === "signing.peers.remove" || ack.name === "signing.set"
      ) return publish(ack);
      return undefined;
    },
  });
  const { signing } = writer.read;
  try {
    await writer.execute({ name: "signing.installation", input: undefined });
    const requests = new DurableRequestRepository(writer);
    const add = await admitSigningChange(requests, "signing.peers.add");
    const accept = await admitSigningChange(requests, "signing.peers.accept");
    const remove = await admitSigningChange(requests, "signing.peers.remove");
    const observations: { peers: number; state: string | undefined }[] = [];
    signing.listen(() =>
      observations.push({
        peers: signing.peers().length,
        state: requests.get(add)?.state,
      })
    );
    const adding = requests.complete(
      {
        name: "signing.peers.add",
        input: { address: "localhost:8080" },
      },
      add,
      add.seq,
    );
    assertEquals(signing.peers(), []);
    assertEquals(observations, []);
    await adding;
    assertEquals(observations, [{ peers: 1, state: "succeeded" }]);

    const accepting = {
      name: "signing.peers.accept",
      input: { accept: true },
    } as const;
    await assertRejects(() =>
      requests.complete(accepting, accept, accept.seq - 1)
    );
    assertEquals(signing.acceptsPeers(), false);
    assertEquals(observations.length, 1);
    await requests.complete(accepting, accept, accept.seq);
    assertEquals(signing.acceptsPeers(), true);
    await requests.complete(
      {
        name: "signing.peers.remove",
        input: { id: signing.peers()[0].id },
      },
      remove,
      remove.seq,
    );
    assertEquals(signing.peers(), []);
    assertEquals(requests.get(remove)?.receipt_kind, "signing-changed");

    const policy = await admitSigningChange(requests, "signing.set");
    const scope = { kind: "default", id: "" } as const;
    const selection = { holderID: "remote", fingerprint: "offered-key" };
    await assertRejects(
      () =>
        requests.complete(
          {
            name: "signing.set",
            input: { scope, selection, offered: [] },
          },
          policy,
          policy.seq,
        ),
      Error,
      "Signing key is not in the pool",
    );
    assertEquals(signing.policy(scope), undefined);
    assertEquals(requests.get(policy)?.state, "running");
    await requests.complete(
      {
        name: "signing.set",
        input: { scope, selection, offered: [selection] },
      },
      policy,
      policy.seq,
    );
    assertEquals(signing.policy(scope), selection);
    assertEquals(requests.get(policy)?.state, "succeeded");
  } finally {
    await writer.close();
  }
});

test("volunteer commits detached agent discovery and custody with the fenced receipt", async function acknowledgeSigningVolunteer() {
  let publish: ReturnType<typeof projectSigningAcks>;
  const writer = await openApplicationDurableStore({
    statePath: await tempDir("signing-volunteer-"),
    busyms: 0,
    reads(queries) {
      const signing = new SigningStore(queries);
      publish = projectSigningAcks(signing);
      return { signing, requests: requestReadProjections(queries) };
    },
    apply(ack) {
      if (ack.name === "signing.volunteer") return publish(ack);
      return undefined;
    },
  });
  try {
    await writer.execute({ name: "signing.installation", input: undefined });
    const { signing } = writer.read;
    const requests = new DurableRequestRepository(writer);
    const source = {
      id: "agent",
      kind: "agent-socket",
      path: "/agent.sock",
      label: "Agent",
    } as const;
    const second = { ...source, id: "second", path: "/second.sock" };
    const keyBytes = decodeBase64(
      "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    );
    const fp = await fingerprint(keyBytes);
    const holder = new SigningHolder(
      signing,
      () => Promise.resolve([source, second]),
      () => ({
        identities: () =>
          Promise.resolve([{ keyBlob: keyBytes, comment: "fixture" }]),
        sign: () => Promise.reject(new Error("Unused agent operation")),
      }),
    );
    const admitted = await admitSigningChange(requests, "signing.volunteer");
    const wrongMethod = await admitSigningChange(requests, "signing.set");
    const toggle = { sourceID: source.id, fingerprint: fp, volunteered: true };
    const volunteer = {
      name: "signing.volunteer",
      input: holder.volunteerFacts(toggle),
    } as const;
    await assertRejects(
      () => requests.complete(volunteer, admitted, admitted.seq),
      Error,
      "not discovered",
    );
    await holder.refresh();
    const facts = holder.volunteerFacts(toggle);
    facts.discovery!.key.publicKey.fill(0);
    assertEquals(
      holder.volunteerFacts(toggle).discovery!.key.publicKey,
      keyBytes,
    );
    const discovered = { ...volunteer, input: holder.volunteerFacts(toggle) };
    const observations: unknown[] = [];
    signing.listen(() =>
      observations.push({
        pool: holder.view().pool.map(({ fingerprint }) => fingerprint),
        sources: signing.sources(),
        receipt: requests.get(admitted)?.receipt_kind,
      })
    );
    await assertRejects(() =>
      requests.complete(discovered, admitted, admitted.seq - 1)
    );
    await assertRejects(
      () => requests.complete(discovered, wrongMethod, wrongMethod.seq),
      Error,
      "Receipt does not match signing change",
    );
    assertEquals(signing.sources(), []);
    assertEquals(signing.keys(), []);
    assertEquals(observations, []);

    const completion = requests.complete(discovered, admitted, admitted.seq);
    assertEquals(holder.view().pool, []);
    assertEquals(requests.get(admitted)?.state, "running");
    await completion;
    assertEquals(observations, [{
      pool: [fp],
      sources: [source],
      receipt: "signing-changed",
    }]);

    const duplicate = await admitSigningChange(
      requests,
      "signing.volunteer",
      "repeat",
    );
    assertEquals(
      (await requests.complete(discovered, duplicate, duplicate.seq)).changed,
      false,
    );
    assertEquals(observations.length, 1);
    const other = await admitSigningChange(
      requests,
      "signing.volunteer",
      "other-source",
    );
    await assertRejects(
      () =>
        requests.complete(
          {
            ...volunteer,
            input: holder.volunteerFacts({ ...toggle, sourceID: second.id }),
          },
          other,
          other.seq,
        ),
      Error,
      "already volunteered from another source",
    );
    assertEquals(signing.sources(), [source]);
    const withdraw = await admitSigningChange(
      requests,
      "signing.volunteer",
      "withdraw",
    );
    await requests.complete(
      {
        ...volunteer,
        input: holder.volunteerFacts({ ...toggle, volunteered: false }),
      },
      withdraw,
      withdraw.seq,
    );
    assertEquals(holder.view().pool, []);
    assertEquals(signing.key(fp)?.volunteered, false);
    assertEquals(requests.get(withdraw)?.state, "succeeded");
  } finally {
    await writer.close();
  }
});
