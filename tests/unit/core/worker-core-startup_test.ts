// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import {
  Prefs,
  processStorage,
  readSessionOwner,
  readSessionPlacement,
  requestReadProjections,
} from "@otk/store";
import { prefsOptions, register } from "../../../core/features/prefs.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import { startCore } from "../../../core/service.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg, fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

test("core HTTP bootstrap starts and stops with no direct database owner", async function startsWithSoleWorker() {
  const config = cfg();
  config.server.port = 0;
  config.state.path = await fixture();
  function unexpectedNativeEffect(): never {
    throw new Error("HTTP health must not use native session data");
  }
  const harness: Harness = {
    capabilities: {},
    core: {
      kind: "test",
      version: "1",
      async start(sink: HarnessSink) {
        await Promise.resolve();
        sink.connection("connected");
        sink.bootstrapComplete();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      identities: unexpectedNativeEffect,
      getSession: unexpectedNativeEffect,
      listSessions: unexpectedNativeEffect,
      listChildren: unexpectedNativeEffect,
      listMessages: unexpectedNativeEffect,
      createSession: unexpectedNativeEffect,
    },
  };
  const store = await openApplicationDurableStore({
    statePath: config.state.path,
    busyms: 0,
    reads: (q) => ({
      prefs: new Prefs(q, prefsOptions),
      requests: requestReadProjections(q),
      ownership: {
        get: (id: string) => readSessionOwner(q, id),
        placement: (id: string) => readSessionPlacement(q, id),
      },
    }),
  });
  const rpc = new RpcRegistry(harness, undefined);
  register(rpc, harness, store.read.prefs);
  const ownership = new OwnershipMap(store.read.ownership, () => {}, {
    async claim(input) {
      return (await store.execute({ name: "sessionOwners.claim", input }))
        .value;
    },
  });
  const app = await startCore({
    cfg: config,
    staticRoot: config.state.path,
    prefs: store.read.prefs,
    rpc,
    instances: InstanceRegistry.standalone(harness),
    durable: {
      ownership,
      availability: processStorage,
      receipts: new DurableStorageRequests(new DurableRequestRepository(store)),
      close: () => store.close(),
    },
  });
  try {
    const response = await fetch(
      `http://127.0.0.1:${app.server.addr.port}/api/health`,
    );
    await response.text();
    assertEquals(response.status, 200);
  } finally {
    await app.stop();
  }
});
