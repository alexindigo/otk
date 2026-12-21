// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { SessionID, SessionsListResult } from "@otk/contract";
import { assertIdentityFields } from "../support/identity-assertions.ts";
import { FakeLlm } from "../support/fake-llm.ts";
import { test, withResources } from "../support/resources.ts";
import { nativeKind, nativeVersion } from "../support/native.ts";
import { nativeDigest, selectedNative } from "../support/native-testing.ts";
import { cfg } from "../support/config.ts";
import { OpencodeTest, waitFor } from "../support/opencode.ts";
import { OpencodeV2Test } from "../support/opencode-v2.ts";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { InstanceDigest } from "../../core/digest/runtime.ts";
import { SessionHierarchy } from "../../core/index/session-hierarchy.ts";
import { IndexStore } from "../../core/index/store.ts";
import { digestWorkerFault } from "../support/digest-worker-fault.ts";

test(`native ${nativeVersion}: moved children retain their family and local anchor`, async () => {
  const fake = new FakeLlm();
  const oc = nativeKind === "opencode-v2-server"
    ? await OpencodeV2Test.start(fake)
    : await OpencodeTest.start(fake);
  const parent = await oc.createSession("Repo parent");
  const directory = oc.directory + "/tree";
  await Deno.mkdir(directory);
  let childID: string;
  if (oc instanceof OpencodeV2Test) {
    const child = await oc.api.session.create({
      parentID: parent.nativeID,
      title: "Moved helper",
    });
    await oc.api.session.move({ sessionID: child.id, directory });
    const moved = await waitFor(
      () => oc.api.session.get({ sessionID: child.id }),
      (row) => row.location.directory === directory,
    );
    assertEquals(moved.parentID, parent.nativeID);
    childID = `opcv2-${child.id}`;
  } else {
    const child = await oc.session<
      { id: string; directory: string; parentID: string }
    >("/session", {
      method: "POST",
      directory,
      body: { title: "Cross-directory helper", parentID: parent.id },
    });
    assertEquals(child.directory, directory);
    assertEquals(child.parentID, parent.id);
    childID = child.id;
  }
  // Exercise the public worker read port, not a package-private SQL reader.
  const nativeReader = nativeDigest(oc, true);
  const bridge = new DigestBridge({
    statePath: oc.root + "/hierarchy",
    ...nativeReader,
    policy: cfg().digest,
    publish() {},
  });
  const options = {
    owner: "session-hierarchy-proof",
    priority: "user" as const,
  };
  try {
    assertIdentityFields(
      await bridge.read("identity.batch", { ids: [childID] }, options),
      [
        { id: childID, directory, parentID: parent.id },
      ],
    );
    assertEquals(
      (await bridge.read("sessions.list", {
        directory,
        parentID: null,
        limit: 1,
      }, options)).items,
      [],
    );
    const local = await bridge.read(
      "sessions.list",
      { directory, limit: 20 },
      options,
    );
    assertEquals(local.items.map((row) => row.id), [childID]);
    const children = await bridge.read("sessions.list", {
      directory: oc.directory,
      parentID: parent.id,
      limit: 20,
    }, options);
    assertEquals(children.items.map((row) => row.id), [childID]);
    if (nativeReader.background) {
      const { signal } = new AbortController();
      const result = await bridge.readMember({
        member: "sessions.list",
        input: {
          workspace: { kind: "directory", path: oc.directory },
          parentID: parent.id as SessionID,
          limit: 20,
        },
      }, signal);
      assert(result.served);
      const { items, sourceGeneration } = result.value as SessionsListResult;
      assertEquals(
        items.map(function child(row) {
          return {
            id: row.id,
            workspace: row.workspace,
            parentID: row.parentID,
          };
        }),
        [{
          id: childID as SessionID,
          workspace: { kind: "directory", path: directory },
          parentID: parent.id as SessionID,
        }],
      );
      assertEquals(sourceGeneration, children.generation);
    }
    const hierarchy = new SessionHierarchy();
    await hierarchy.prepare(
      local.items,
      (ids, signal) =>
        bridge.read("identity.batch", { ids: [...ids] }, {
          ...options,
          signal,
        }),
    );
    assertEquals(hierarchy.node(childID)?.rootID, parent.id);
    assertEquals(hierarchy.node(childID)?.anchorID, childID);
    console.info(
      JSON.stringify({
        version: nativeVersion,
        childID,
        parentID: parent.id,
        childDirectory: directory,
        parentDirectory: oc.directory,
        rootsInChildDirectory: 0,
        childIDs: children.items.map((row) => row.id),
      }),
    );
  } finally {
    await bridge.stop();
  }
});

Deno.test({
  name:
    "A10 installs a cold terminal child and its nonterminal ancestor without list demand",
  ignore: !nativeVersion.startsWith("1."),
  fn: function testColdTerminalAncestry() {
    return coldTerminalAncestry(false);
  },
});

Deno.test({
  name: "The reader drops an in-flight terminal packet after disconnect",
  ignore: !nativeVersion.startsWith("1."),
  fn: function testTerminalGenerationFence() {
    return coldTerminalAncestry(true);
  },
});

function coldTerminalAncestry(disconnect: boolean): Promise<void> {
  return withResources("cold terminal ancestry", async () => {
    const fake = new FakeLlm();
    const native = await selectedNative(fake);
    assert("session" in native);
    const parent = await native.createSession("Untouched ancestor");
    const child = await native.session<{ id: string }>("/session", {
      method: "POST",
      body: { title: "Completed child", parentID: parent.id },
    });
    fake.queue({ chunks: ["Child finished before reader startup"] });
    await native.prompt(child.id, "Finish with a short reply.");
    await waitFor(
      () =>
        native.request<{
          info: { role: string; time: { completed?: number } };
        }[]>(`/session/${child.id}/message?limit=5`),
      (rows) =>
        rows.some(({ info }) =>
          info.role === "assistant" && !!info.time.completed
        ),
    );
    const index = new IndexStore();
    const digest = new InstanceDigest(
      {
        id: "terminal-ancestry",
        digestStatePath: native.root + "/terminal-ancestry",
      },
      {
        ...nativeDigest(native, true),
        managedReader: true,
        policy: cfg().digest,
      },
      function diagnostic() {},
    );
    digest.bindIndex(index);
    let dropped = false;
    if (disconnect) {
      let handled = false;
      digestWorkerFault({
        received(packet) {
          if (
            handled || packet.t !== "catalog" || !packet.terminalInventory ||
            !packet.entries.some(({ id }) => id === child.id)
          ) return;
          handled = true;
          digest.bridge.readerStatus(false);
          // The bridge processes this same packet before the next task.
          setTimeout(function afterDelivery() {
            dropped = true;
          }, 0);
        },
      });
    }
    try {
      await digest.bridge.start();
      assertEquals(index.getMetadata(parent.id), undefined);
      assertEquals(index.getMetadata(child.id), undefined);
      digest.bridge.readerStatus(true);
      if (disconnect) {
        await waitFor(() => dropped, Boolean);
        assertEquals(index.getMetadata(child.id), undefined);
        digest.bridge.readerStatus(true, true);
      }
      const terminal = await waitFor(
        () => index.getMetadata(child.id),
        (row) => row?.activity?.outcome === "succeeded",
      );
      assertEquals(terminal?.parentID, parent.id);
      const ancestor = index.getMetadata(parent.id);
      assertEquals(ancestor?.title, "Untouched ancestor");
      assertEquals(ancestor?.activity?.terminal, undefined);
    } finally {
      await digest.bridge.stop();
    }
  });
}
