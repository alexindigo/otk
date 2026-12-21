// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import type {
  AdapterSettingsSnapshot,
  ContentSession,
  RpcResult,
  SessionListPage,
} from "@otk/protocol";
import { RequestFailure } from "@otk/client";
import composition from "../fixtures/adapter-composition.json" with {
  type: "json",
};
import { selectedNative } from "../support/native-testing.ts";
import { test } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { waitFor } from "../support/wait-for.ts";
import { WsClient } from "../support/ws-client.ts";

test("a running sidecar hides a disabled host adapter's session and restores it live", async function hostToggle() {
  const native = await selectedNative();
  const registeredHost = native.kind === composition.hostV2RuntimeKind;
  const kind = composition.hostKinds[registeredHost ? 1 : 0];
  const app = await SidecarTest.start(native, {
    adapters: { override: false },
  });
  const client = new WsClient(app.url);
  const peer = new WsClient(app.url);
  await client.connect(native.directory);
  await peer.connect(native.directory);
  const pid = app.process.pid;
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
  assertEquals(await setting(client), [false, false, false]);
  async function toggle(enabled: boolean, force = false) {
    const start = peer.frames.length;
    assertEquals(
      await client.rpc("adapters.set", { kind, enabled, force }),
      null,
    );
    assertEquals(await setting(client), [enabled, enabled, false]);
    await peer.wait(function published(frame) {
      return frame.t === "adapters" && peer.frames.indexOf(frame) >= start &&
        frame.items.some((row) =>
          row.kind === kind && row.enabled === enabled &&
          row.applied === enabled
        );
    });
    await peer.wait(function roster(frame) {
      return frame.t === "harness" && peer.frames.indexOf(frame) >= start &&
        frame.roster?.instances.some((item) =>
            enabled
              ? item.adapterKind === kind
              : item.id === frame.roster?.default && item.kind === "none"
          ) === true;
    });
    if (enabled) {
      await peer.wait((frame) =>
        frame.t === "harness" && peer.frames.indexOf(frame) >= start &&
        frame.target?.adapterKind === kind &&
        frame.target.status === "connected"
      );
    }
    assertEquals(app.process.pid, pid);
  }
  await toggle(true);
  assertEquals(await setting(client), [true, true, false]);
  const session = await client.rpc<ContentSession>("session.create", {
    directory: native.directory,
    title: "Persistent adapter session",
  });
  await waitFor(
    () => client.entry(session.id),
    (entry) =>
      entry?.status === "idle" &&
      (!registeredHost || entry.activityAuthority === "current"),
  );
  if (!registeredHost) {
    // V1 publishes the new session before it has a fresh activity observation.
    const refusal = await assertRejects(
      () => client.rpc("adapters.set", { kind, enabled: false }),
      RequestFailure,
    );
    assertEquals(refusal.failure.code, "adapter.unproven");
    assertEquals(await setting(client), [true, true, false]);
  }
  await toggle(false, !registeredHost);
  assertEquals(await setting(client), [false, false, false]);
  await client.wait((frame) =>
    frame.t === "index.patch" &&
    frame.ops.some((op) => op.op === "evict" && op.id === session.id)
  );
  assertEquals((await sessions(client)).items, []);
  assertEquals(
    (await (await fetch(`${app.url}/api/health`)).json()).harness.kind,
    "none",
  );
  await toggle(true);
  assertEquals(await setting(client), [true, true, false]);
  const page = await sessions(client);
  assertEquals(
    page.items.find(function matches(row) {
      return row.id === session.id;
    })?.title,
    session.title,
  );
  const created = await client.rpc<RpcResult<"tasks.createSession">>(
    "tasks.createSession",
    { directory: native.directory, slot: kind },
  );
  assertEquals(created.task.sessions, [created.session.id]);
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
