// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import { digestWorkerFault } from "../../support/digest-worker-fault.ts";
import { cfg } from "../../support/config.ts";
import { FakeLlm } from "../../support/fake-llm.ts";
import { nativeKind } from "../../support/native.ts";
import { OpencodeV2Test } from "../../support/opencode-v2.ts";
import { waitFor } from "../../support/opencode.ts";
import { resources, tempDir, withResources } from "../../support/resources.ts";

const skipRecovery = nativeKind !== "opencode-v2-server";
function startRecoveryNative() {
  return OpencodeV2Test.start(new FakeLlm());
}

Deno.test({
  name:
    "worker failure revalidates previously published V2 keys without population catalog admission",
  ignore: skipRecovery,
  fn: () =>
    withResources("worker key reconciliation", async () => {
      const native = await startRecoveryNative(),
        target = await native.createSession("Retained ready key"),
        settings = cfg();
      let revision = -1, ready = false, faults = 0;
      const failWorker = digestWorkerFault();
      const bridge = new DigestBridge({
        statePath: await tempDir("recovery-state-"),
        provider: native.kind,
        native: {
          serviceFile: native.serviceFile,
          db: native.db,
          requestms: settings.harness.requestms,
          attachments: settings.attachments,
        },
        policy: { ...settings.digest, cpu: 1, idlems: 1, retryms: 10 },
        publish: (value) => {
          if (value.sessionID === target.id) {
            revision = value.revision;
            ready = value.delta.summary.state === "ready";
          }
        },
        diagnostic() {},
        unready: (ids) => {
          assertEquals(ids, [target.id]);
          faults++;
          ready = false;
        },
      });
      resources().defer("recovery bridge", () => bridge.stop());
      bridge.scope("viewer", { sessions: [target.id] });
      await bridge.start();
      assertEquals(
        (await bridge.catalog(1, new AbortController().signal)).entries,
        [],
      );
      await bridge.hydrate([target.id], new AbortController().signal);
      await waitFor(() => ready, Boolean);
      const before = revision;
      failWorker();
      await waitFor(() => faults, (value) => value === 1);
      await waitFor(() => ({ ready, revision }), (value) =>
        value.ready && value.revision > before);
      assertEquals(faults, 1);
    }),
});

Deno.test({
  name: "crashed digest worker retries a locked reopen and resumes publishing",
  ignore: skipRecovery,
  fn: () =>
    withResources("locked worker reopen", async function testLockedReopen() {
      const native = await startRecoveryNative();
      const target = await native.createSession("Retry locked reopen");
      const settings = cfg();
      const statePath = await tempDir("locked-reopen-");
      const failWorker = digestWorkerFault();
      const failures: string[] = [];
      let revision = -1, ready = false;
      let lock: DatabaseSync | undefined;
      const bridge = new DigestBridge({
        statePath,
        provider: native.kind,
        native: {
          serviceFile: native.serviceFile,
          db: native.db,
          requestms: settings.harness.requestms,
          attachments: settings.attachments,
        },
        policy: { ...settings.digest, cpu: 1, idlems: 1, retryms: 10 },
        publish(value) {
          if (value.sessionID === target.id) {
            revision = value.revision;
            ready = value.delta.summary.state === "ready";
          }
        },
        diagnostic(error) {
          failures.push(error.message);
          if (error.message === "database is locked" && lock) {
            lock.exec("ROLLBACK");
            lock.close();
            lock = undefined;
          }
        },
        unready() {
          ready = false;
        },
      });
      resources().defer("locked reopen bridge", () => bridge.stop());
      try {
        bridge.scope("viewer", { sessions: [target.id] });
        await bridge.start();
        await bridge.hydrate([target.id], new AbortController().signal);
        await waitFor(() => ready, Boolean);
        const before = revision;
        lock = new DatabaseSync(join(statePath, "digest.db"));
        lock.exec("BEGIN IMMEDIATE");
        failWorker();
        await waitFor(
          () => failures.includes("database is locked"),
          Boolean,
        );
        await waitFor(
          () => ({ ready, revision }),
          (value) => value.ready && value.revision > before,
        );
        assertEquals(lock, undefined);
        assertEquals(
          failures.filter((message) => message === "database is locked").length,
          1,
        );
      } finally {
        lock?.close();
      }
    }),
});
