// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { decideManagedInitialScanSettlement } from "../../../core/digest/reader-settlement.ts";
import { decideManagedReaderStatusAction } from "../../../core/reports/host.ts";
import { buildFilesRetainAcknowledgement } from "../../../core/features/catalogs.ts";
import {
  catalogPullFailureSnapshot,
  decideHostedCatalogPullRetry,
} from "../../../core/reports/hosted-catalogs.ts";
import { HostedRevisions } from "../../../core/reports/hosted-reads.ts";

Deno.test("decideManagedInitialScanSettlement settles done without terminals and retries startup errors", () => {
  // V2 with no database yet: scan completes with done: true and terminalsComplete: false.
  assertEquals(
    decideManagedInitialScanSettlement({
      aborted: false,
      lifetimeAborted: false,
      readerReady: true,
      failed: false,
      startup: true,
      done: true,
      terminalsComplete: false,
      retryAttempt: 0,
      maxRetries: 3,
      retryMs: 250,
      wakeAdvanced: false,
    }),
    { kind: "complete" },
  );

  // Startup scan failure retries up to maxRetries then settles complete.
  assertEquals(
    decideManagedInitialScanSettlement({
      aborted: false,
      lifetimeAborted: false,
      readerReady: true,
      failed: true,
      startup: true,
      done: false,
      terminalsComplete: false,
      retryAttempt: 0,
      maxRetries: 3,
      retryMs: 250,
      wakeAdvanced: false,
    }),
    { kind: "retry", delayMs: 250 },
  );
  assertEquals(
    decideManagedInitialScanSettlement({
      aborted: false,
      lifetimeAborted: false,
      readerReady: true,
      failed: true,
      startup: true,
      done: false,
      terminalsComplete: false,
      retryAttempt: 3,
      maxRetries: 3,
      retryMs: 250,
      wakeAdvanced: false,
    }),
    { kind: "complete" },
  );

  // Aborted owner drains immediately only when reader is ready and worker is alive.
  assertEquals(
    decideManagedInitialScanSettlement({
      aborted: true,
      lifetimeAborted: false,
      readerReady: true,
      failed: false,
      startup: true,
      done: false,
      terminalsComplete: false,
      retryAttempt: 0,
      maxRetries: 3,
      retryMs: 250,
      wakeAdvanced: false,
    }),
    { kind: "drain" },
  );
  assertEquals(
    decideManagedInitialScanSettlement({
      aborted: true,
      lifetimeAborted: false,
      readerReady: false,
      failed: false,
      startup: true,
      done: false,
      terminalsComplete: false,
      retryAttempt: 0,
      maxRetries: 3,
      retryMs: 250,
      wakeAdvanced: false,
    }),
    { kind: "idle" },
  );
});

Deno.test("decideManagedReaderStatusAction preserves replacement across reconnecting and begins history on connect", () => {
  assertEquals(
    decideManagedReaderStatusAction({
      state: "reconnecting",
      digestConnected: true,
      readerSetupChanged: true,
      replaceDigestSetup: false,
      managedReaderEnabled: true,
      canObserveInitialComplete: true,
    }),
    { kind: "disconnect", rememberReplace: true },
  );
  assertEquals(
    decideManagedReaderStatusAction({
      state: "connected",
      digestConnected: false,
      readerSetupChanged: false,
      replaceDigestSetup: true,
      managedReaderEnabled: true,
      canObserveInitialComplete: true,
    }),
    { kind: "connect", beginHistory: true, replace: true },
  );
});

Deno.test("buildFilesRetainAcknowledgement enforces files-only retain acknowledgement", () => {
  assertEquals(
    buildFilesRetainAcknowledgement(
      {
        directory: "/repo",
        generation: "g1",
        revision: 4,
        paths: { style: "posix", separator: "/" },
        values: { files: { state: "digesting", revision: 4 } },
      },
      "inst-1",
    ),
    {
      retained: "files",
      directory: "/repo",
      instance: "inst-1",
      generation: "g1",
      revision: 4,
    },
  );
});

Deno.test("decideHostedCatalogPullRetry and catalogPullFailureSnapshot handle retry and exhaustion", () => {
  assertEquals(decideHostedCatalogPullRetry(0, 3, false), "retry");
  assertEquals(decideHostedCatalogPullRetry(3, 3, false), "exhausted");
  assertEquals(decideHostedCatalogPullRetry(0, 3, true), "aborted");

  const revisions = new HostedRevisions();
  const snap = catalogPullFailureSnapshot(
    {
      directory: "/repo",
      generation: "g1",
      revision: 1,
      paths: { style: "posix", separator: "/" },
      values: {
        models: { state: "digesting", revision: 1 },
        agents: { state: "ready", revision: 1, value: [] },
      },
    },
    new Error("pull failed"),
    { generation: () => "g1", revisions: () => revisions },
  );
  assertEquals(snap.values.models?.state, "unavailable");
  assertEquals(typeof snap.values.models?.failure?.code, "string");
  assertEquals(snap.values.agents?.state, "ready");
});
