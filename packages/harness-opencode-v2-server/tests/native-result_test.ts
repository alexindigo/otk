// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { type HarnessSink, SessionIndex } from "@otk/harness";
import type { OperationContext } from "@otk/protocol";
import { cfg } from "../../../tests/support/config.ts";
import { bounded } from "../../../tests/support/resources.ts";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { OpencodeV2ServerAdapter } from "../adapter.ts";
import type { V2Client } from "../client.ts";

for (
  const [action, mode] of [
    ["create", "accepted"],
    ["create", "rejected"],
    ["create", "retired"],
    ["remove", "accepted"],
    ["remove", "rejected"],
  ] as const
) {
  Deno.test(`V2 ${action} joins ${mode} live ownership before publication`, async () => {
    const { harness, messages } = cfg();
    const adapter = new OpencodeV2ServerAdapter(
      { serviceFile: "unused", harness, messages },
      testPublication(messages),
    );
    const native = {
      id: "ses_child",
      parentID: "ses_parent",
      projectID: "project",
      title: "Exact native outcome",
      location: { directory: "/repo" },
      time: { created: 1, idle: 2 },
      outcome: "succeeded",
    };
    let effects = 0, waits = 0, publications = 0;
    const owner = new AbortController();
    const client = {
      signal: owner.signal,
      read: () => Promise.resolve(native),
      effect: () => {
        effects++;
        return Promise.resolve(native);
      },
      sequence: (_id: string, run: () => Promise<unknown>) => run(),
    } as unknown as V2Client;
    Object.defineProperty(adapter.stream, "client", { value: client });
    adapter.stream.start = () => Promise.resolve();
    adapter.stream.stop = () => Promise.resolve();
    const entered = Promise.withResolvers<() => boolean>();
    const ack = Promise.withResolvers<boolean>();
    const retaining = Promise.withResolvers<void>();
    const retained = Promise.withResolvers<void>();
    const rejection = new Error("writer rejected acknowledgement");
    const index = Object.assign(new SessionIndex(), {
      admitLive(witness: unknown, current: () => boolean) {
        assertEquals(witness, {
          id: "opcv2-ses_child",
          parentID: "opcv2-ses_parent",
          terminal: 2,
          directory: "/repo",
        });
        entered.resolve(current);
        return ack.promise;
      },
    });
    const sink: HarnessSink = {
      index,
      indexUpsert(row) {
        publications++;
        index.upsertMetadata(row);
      },
      connection() {},
      indexReset() {},
      indexRemove(id) {
        publications++;
        assertEquals(id, "opcv2-ses_child");
      },
      content() {},
      bootstrapComplete() {},
      invalidate() {},
      joinPublication(current) {
        assertEquals(current(), true);
        retaining.resolve();
        return retained.promise;
      },
    };
    await adapter.core.start(sink);
    const operation: OperationContext = {
      signal: new AbortController().signal,
      key: { key: action, clientID: "client", window: "window" },
      progress() {},
      beforeEffect: () => Promise.resolve(),
      checkpoint: () => Promise.resolve(),
      wait<T>(promise: Promise<T>): Promise<T> {
        waits++;
        return promise;
      },
    };
    let settled = false;
    const result = (action === "create"
      ? adapter.core.createSession({
        directory: "/repo",
        parentID: "opcv2-ses_parent",
      }, operation)
      : adapter.capabilities.sessionActions!.remove(
        "opcv2-ses_child",
        operation,
      ))
      .finally(() => settled = true);
    void result.catch(() => {});
    try {
      const current = await bounded(
        "native result ownership admission",
        entered.promise,
      );
      assertEquals(effects, action === "create" ? 1 : 0);
      assertEquals(publications, 0);
      assertEquals(settled, false);
      assertEquals(current(), true);
      if (mode === "rejected") {
        ack.reject(rejection);
        assertEquals(await assertRejects(() => result), rejection);
      } else {
        if (mode === "retired") {
          owner.abort();
          assertEquals(current(), false);
        }
        ack.resolve(true);
        if (mode === "accepted") {
          await bounded("retention acknowledgement", retaining.promise);
          assertEquals(publications, 1);
          assertEquals(settled, false);
          retained.resolve();
        }
        const value = await result;
        if (action === "create") {
          if (!value) throw new Error("Expected exact native create result");
          assertEquals(value.id, "opcv2-ses_child");
          assertEquals(value.parentID, "opcv2-ses_parent");
          assertEquals(value.title, "Exact native outcome");
        } else assertEquals(value, undefined);
      }
      assertEquals(effects, action === "create" || mode === "accepted" ? 1 : 0);
      assertEquals(publications, mode === "accepted" ? 1 : 0);
      // The ownership acknowledgement (not the stubbed POST) yields its turn.
      assertEquals(waits >= 1, true);
    } finally {
      ack.resolve(false);
      retained.resolve();
      await result.catch(() => {});
      await adapter.core.stop();
    }
  });
}
