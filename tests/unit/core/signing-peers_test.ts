// SPDX-License-Identifier: LGPL-3.0-only
import {
  assertEquals,
  assertExists,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { decodeBase64 } from "@std/encoding/base64";
import { decodePeerMessage, peerVersion } from "@otk/protocol";
import { fingerprint } from "@otk/signing";
import {
  OtkDb,
  requestReadProjections,
  signingMigrations,
  SigningStore,
} from "@otk/store";
import { SigningPeers } from "../../../core/peers/pool.ts";
import type {
  PeerStream,
  PeerTransport,
} from "../../../core/peers/transport.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { projectSigningAcks } from "../../../core/storage/signing-commands.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { admitSigningChange } from "./fixtures/signing-receipt.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";

function pair() {
  let left!: ReadableStreamDefaultController<string>;
  let right!: ReadableStreamDefaultController<string>;
  let closed = false;
  const lifetime = new AbortController();
  const first = new ReadableStream<string>({
    start(controller) {
      left = controller;
    },
  });
  const second = new ReadableStream<string>({
    start(controller) {
      right = controller;
    },
  });
  function close() {
    if (closed) return;
    closed = true;
    left.close();
    right.close();
    lifetime.abort();
  }
  function endpoint(
    source: ReadableStream<string>,
    remote: ReadableStreamDefaultController<string>,
  ): PeerStream {
    const reader = source.getReader();
    return {
      closed: lifetime.signal,
      async receive() {
        return (await reader.read()).value;
      },
      send(text) {
        remote.enqueue(text);
      },
      close,
    };
  }
  return [endpoint(first, right), endpoint(second, left)] as const;
}

async function until(condition: () => boolean) {
  const timeout = AbortSignal.timeout(5_000);
  while (!condition()) {
    timeout.throwIfAborted();
    await new Promise(function tick(resolve) {
      setTimeout(resolve, 1);
    });
  }
}

Deno.test("direct pool survives a dialer's disconnect without replaying its sign or relaying its keys", async function () {
  const root = await Deno.makeTempDir({ prefix: "peer-pool-" });
  const dbA = new OtkDb(`${root}/a`, [signingMigrations], { busyms: 1000 });
  const dbB = new OtkDb(`${root}/b`, [signingMigrations], { busyms: 1000 });
  const publicKey =
    "AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const fp = await fingerprint(decodeBase64(publicKey));
  const stores = [new SigningStore(dbA), new SigningStore(dbB)];
  const [left, right] = stores;
  const holderID = left.installation();
  const recipientID = right.installation();
  const ref = { holderID, fingerprint: fp };
  const incoming = new Map<string, (stream: PeerStream) => void>();
  const peers = new Map<string, PeerStream>();
  let dials = 0;
  function carrier(address: string): PeerTransport {
    return {
      dial(destination, signal) {
        signal.throwIfAborted();
        dials++;
        const route = incoming.get(destination);
        if (!route) return Promise.reject(new Error("Unreachable"));
        const [from, to] = pair();
        peers.set(address, from);
        route(to);
        return Promise.resolve(from);
      },
      accept(handler) {
        incoming.set(address, handler);
        return function release() {
          incoming.delete(address);
        };
      },
    };
  }
  let volunteered = true;
  let held: PromiseWithResolvers<Uint8Array> | undefined;
  let calls = 0;
  const holder = new SigningPeers(left, carrier("a:1"), {
    id: holderID,
    label: "holder A",
    offers() {
      return volunteered
        ? [{ publicKey, fingerprint: fp, label: "key", online: true }]
        : [];
    },
    refresh() {
      return Promise.resolve();
    },
    sign(key, data, flags) {
      calls++;
      assertEquals(key, ref);
      assertEquals(flags, 0);
      return held?.promise ?? Promise.resolve(data);
    },
  });
  const recipient = new SigningPeers(right, carrier("b:1"), {
    id: recipientID,
    label: "requester B",
    offers() {
      return [];
    },
    refresh() {
      return Promise.resolve();
    },
    sign() {
      throw new Error("Not a holder");
    },
  });
  try {
    holder.start();
    recipient.start();
    assertEquals(incoming.size, 0);
    right.setAcceptsPeers(true);
    left.addPeer("b:1");
    await until(() => recipient.pool().some(({ online }) => online));
    assertEquals(dials, 1);
    assertEquals(recipient.pool(), [{
      ...ref,
      publicKey,
      label: "key",
      holderLabel: "holder A",
      online: true,
    }]);
    assertEquals(holder.pool(), []);
    assertEquals(holder.peers()[0].id, recipientID);
    assertEquals(recipient.pin(ref), decodeBase64(publicKey));
    assertEquals(
      await recipient.sign(ref, new Uint8Array([1]), 0),
      new Uint8Array([1]),
    );

    const [probe, incomingProbe] = pair();
    const probeID = crypto.randomUUID();
    incoming.get("b:1")!(incomingProbe);
    try {
      probe.send(JSON.stringify({
        t: "hello",
        version: peerVersion,
        id: probeID,
        label: "peer C",
      }));
      assertEquals(decodePeerMessage((await probe.receive())!).t, "hello");
      assertEquals(decodePeerMessage((await probe.receive())!), {
        t: "offers",
        keys: [],
      });
      const id = crypto.randomUUID();
      probe.send(JSON.stringify({
        t: "sign",
        id,
        key: ref,
        data: "AA==",
        flags: 0,
      }));
      assertEquals(decodePeerMessage((await probe.receive())!), {
        t: "signature",
        id,
        signature: null,
      });
      assertEquals(calls, 1);
    } finally {
      probe.close();
      right.removePeer(probeID);
    }

    held = Promise.withResolvers<Uint8Array>();
    const sign = recipient.sign(ref, new Uint8Array([2]), 0);
    const refused = assertRejects(
      () => sign,
      Error,
      "signing key holder offline",
    );
    await until(() => calls === 2);
    peers.get("a:1")!.close();
    await refused;
    assertEquals(recipient.pool()[0].online, false);
    assertThrows(() => recipient.pin(ref), Error, "signing key holder offline");
    held.resolve(new Uint8Array([2]));
    held = undefined;
    await until(() => recipient.pool()[0].online);
    assertEquals(dials, 2);
    assertEquals(calls, 2);

    volunteered = false;
    holder.publish();
    await until(() => recipient.pool().length === 0);
    assertEquals(recipient.pin(ref), undefined);
    await assertRejects(
      () => recipient.sign(ref, new Uint8Array([3]), 0),
      Error,
      "no longer volunteered",
    );

    right.addPeer("a:1");
    await until(() =>
      recipient.peers().some((row) =>
        row.id === holderID && row.address === "a:1"
      )
    );
    await until(() => holder.peers()[0].online && recipient.peers()[0].online);
    assertEquals(holder.peers().length, 1);
    assertEquals(recipient.peers().length, 1);
    assertExists(recipient.peers()[0].lastSeen);
    right.removePeer(holderID);
    left.removePeer(recipientID);
    assertEquals(recipient.peers().length, 0);
    right.setAcceptsPeers(false);
    assertEquals(incoming.size, 0);
  } finally {
    held?.resolve(new Uint8Array());
    await Promise.all([holder.close(), recipient.close()]);
    dbA.close();
    dbB.close();
    await Deno.remove(root, { recursive: true });
  }
});

test("worker-backed peers wait for enrollment, fence stale hello and join disconnect on close", async function workerPeerLifetime() {
  let publish: ReturnType<typeof projectSigningAcks>;
  const writer = await openApplicationDurableStore({
    statePath: await tempDir("signing-peer-worker-"),
    busyms: 0,
    reads(queries) {
      const signing = new SigningStore(queries);
      publish = projectSigningAcks(signing);
      return { signing, requests: requestReadProjections(queries) };
    },
    apply(ack) {
      if (
        ack.name === "signing.peers.accept" ||
        ack.name === "signing.peers.remove" ||
        ack.name === "signing.peers.enroll" ||
        ack.name === "signing.peers.disconnect"
      ) return publish(ack);
      return undefined;
    },
  });
  const { signing } = writer.read;
  const requests = new DurableRequestRepository(writer);
  let incoming: ((stream: PeerStream) => void) | undefined;
  const enrollmentEntered = Promise.withResolvers<void>();
  const enrollmentRelease = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<string>();
  const disconnectRelease = Promise.withResolvers<void>();
  const disconnectResult = Promise.withResolvers<boolean>();
  const secondEntered = Promise.withResolvers<void>();
  const secondRelease = Promise.withResolvers<void>();
  const shutdownEntered = Promise.withResolvers<void>();
  const shutdownRelease = Promise.withResolvers<void>();
  const activeID = crypto.randomUUID();
  const staleID = crypto.randomUUID();
  const shutdownID = crypto.randomUUID();
  const disconnects: string[] = [];
  let peers: SigningPeers | undefined;
  function connect(id: string): PeerStream {
    const [remote, stream] = pair();
    incoming!(stream);
    remote.send(
      JSON.stringify({ t: "hello", version: peerVersion, id, label: id }),
    );
    return remote;
  }
  try {
    const { value: id } = await writer.execute({
      name: "signing.installation",
      input: undefined,
    });
    const denied = await writer.execute({
      name: "signing.peers.enroll",
      input: { id: activeID, label: "denied" },
    });
    assertEquals(denied.value, { accepted: false, changed: false });
    const accept = await admitSigningChange(requests, "signing.peers.accept");
    await requests.complete(
      { name: "signing.peers.accept", input: { accept: true } },
      accept,
      accept.seq,
    );
    peers = new SigningPeers(signing, {
      dial: () => Promise.reject(new Error("No outbound route")),
      accept(handler) {
        incoming = handler;
        return function revoke() {
          incoming = undefined;
        };
      },
    }, {
      id,
      label: "local",
      offers: () => [],
      refresh: () => Promise.resolve(),
      sign: () => Promise.reject(new Error("No holder")),
    }, {
      async enroll(input) {
        const { value } = await writer.execute({
          name: "signing.peers.enroll",
          input,
        });
        if (input.id === activeID) {
          enrollmentEntered.resolve();
          await enrollmentRelease.promise;
        } else if (input.id === staleID) {
          secondEntered.resolve();
          await secondRelease.promise;
        } else {
          shutdownEntered.resolve();
          await shutdownRelease.promise;
        }
        return value.accepted;
      },
      async disconnect(id) {
        disconnects.push(id);
        disconnected.resolve(id);
        await disconnectRelease.promise;
        const { value } = await writer.execute({
          name: "signing.peers.disconnect",
          input: { id },
        });
        disconnectResult.resolve(value.changed);
      },
    });
    peers.start();
    const observedOnline: string[] = [];
    peers.listen(() => {
      for (const row of peers!.peers()) {
        if (row.online) observedOnline.push(row.id);
      }
    });
    const active = connect(activeID);
    assertEquals(decodePeerMessage((await active.receive())!).t, "hello");
    await bounded(
      "enrollment waiting for acknowledgement",
      enrollmentEntered.promise,
    );
    assertEquals(peers.peers().map(({ online }) => online), [false]);
    assertEquals(observedOnline, []);
    enrollmentRelease.resolve();
    assertEquals(decodePeerMessage((await active.receive())!).t, "offers");
    assertEquals(peers.peers().map(({ online }) => online), [true]);

    const stale = connect(staleID);
    assertEquals(decodePeerMessage((await stale.receive())!).t, "hello");
    await bounded(
      "stale enrollment waiting for acknowledgement",
      secondEntered.promise,
    );
    stale.close();
    secondRelease.resolve();
    active.close();
    assertEquals(
      await bounded(
        "disconnect waiting for acknowledgement",
        disconnected.promise,
      ),
      activeID,
    );
    assertEquals(peers.peers().some(({ online }) => online), false);
    assertEquals(observedOnline.includes(staleID), false);
    const remove = await admitSigningChange(requests, "signing.peers.remove");
    await requests.complete(
      { name: "signing.peers.remove", input: { id: activeID } },
      remove,
      remove.seq,
    );
    const shutdown = connect(shutdownID);
    assertEquals(decodePeerMessage((await shutdown.receive())!).t, "hello");
    await bounded(
      "shutdown enrollment waiting for acknowledgement",
      shutdownEntered.promise,
    );
    let stopped = false;
    const closed = peers.close().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    assertEquals(incoming, undefined);
    assertEquals(stopped, false);
    disconnectRelease.resolve();
    assertEquals(
      await bounded("removed peer touch result", disconnectResult.promise),
      false,
    );
    assertEquals(stopped, false);
    shutdownRelease.resolve();
    await closed;
    assertEquals(disconnects, [activeID]);
    assertEquals(await shutdown.receive(), undefined);
    assertEquals(observedOnline.includes(shutdownID), false);
    assertEquals(
      signing.peers().map(({ id }) => id),
      [staleID, shutdownID].sort(),
    );
  } finally {
    enrollmentRelease.resolve();
    secondRelease.resolve();
    disconnectRelease.resolve();
    shutdownRelease.resolve();
    await peers?.close();
    await writer.close();
  }
});
