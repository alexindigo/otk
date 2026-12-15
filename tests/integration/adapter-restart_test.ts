// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  AdapterSettingsSnapshot,
  ContentSession,
  SessionListPage,
} from "@otk/protocol";
import { RequestFailure } from "@otk/client";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import { selectedNative } from "../support/native-testing.ts";
import { test } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

test("host toggle is saved before restart and the original session returns after re-enable", async function hostToggle() {
  const native = await selectedNative();
  const kind = composition
    .hostKinds[native.kind === composition.hostV2RuntimeKind ? 1 : 0];
  const app = await SidecarTest.start(native, {
    adapters: { override: false },
  });
  async function connect() {
    const client = new WsClient(app.url);
    await client.connect(native.directory);
    return client;
  }
  async function restart(client: WsClient) {
    await client.close();
    await app.restart();
    return await connect();
  }
  async function setting(client: WsClient) {
    const row = (await client.rpc<AdapterSettingsSnapshot>("adapters.list", {}))
      .items.find(function matches(entry) {
        return entry.kind === kind;
      });
    assert(row);
    return [row.enabled, row.applied, row.locked];
  }
  function sessions(client: WsClient) {
    return client.rpc<SessionListPage>("sessions.list", {
      directory: native.directory,
      parentID: null,
    });
  }
  let client = await connect();
  assertEquals(await setting(client), [false, false, false]);
  const peer = await connect();
  assertEquals(await client.rpc("adapters.set", { kind, enabled: true }), null);
  await peer.wait(function savedBeforeRestart(frame) {
    return frame.t === "adapters" && frame.items.some(function matches(row) {
      return row.kind === kind && row.enabled && !row.applied;
    });
  });
  await peer.close();
  assertEquals(await setting(client), [true, false, false]);
  client = await restart(client);
  assertEquals(await setting(client), [true, true, false]);
  const session = await client.rpc<ContentSession>("session.create", {
    directory: native.directory,
    title: "Persistent adapter session",
  });
  await client.rpc("adapters.set", { kind, enabled: false });
  assertEquals(await setting(client), [false, true, false]);
  client = await restart(client);
  assertEquals(await setting(client), [false, false, false]);
  assertEquals((await sessions(client)).items, []);
  assertEquals(
    (await (await fetch(`${app.url}/api/health`)).json()).harness.kind,
    "none",
  );
  await client.rpc("adapters.set", { kind, enabled: true });
  client = await restart(client);
  assertEquals(await setting(client), [true, true, false]);
  await client.wait(function ready(frame) {
    return frame.t === "bootstrap.complete";
  });
  const page = await sessions(client);
  assertEquals(
    page.items.find(function matches(row) {
      return row.id === session.id;
    })?.title,
    session.title,
  );
});

test("configuration override locks writes and leaves all adapters off", async function lockedOverride() {
  const native = await selectedNative();
  const app = await SidecarTest.start(native, {
    adapters: { override: true, enabled: [] },
  });
  const client = new WsClient(app.url);
  await client.connect();
  const { items } = await client.rpc<AdapterSettingsSnapshot>(
    "adapters.list",
    {},
  );
  assertEquals(items.length, 3);
  for (const row of items) {
    assertEquals([row.enabled, row.applied, row.locked], [false, false, true]);
  }
  await assertRejects(
    function setLocked() {
      return client.rpc("adapters.set", { kind: items[0].kind, enabled: true });
    },
    RequestFailure,
    "Set in configuration",
  );
});
