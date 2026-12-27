// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { openInstanceStorage } from "../../../core/digest/reader-storage.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { hydratedFacts, sessionFactsSource } from "../hydrated-facts.ts";

test("V2 startup reads only same-service scalar facts and forgets deleted rows", async function startupFacts() {
  const root = await tempDir("startup-facts-");
  const writer = openInstanceStorage(root, "fixture");
  const reader = openInstanceStorage(root, "fixture");
  const signal = new AbortController().signal;
  const service = {
    endpoint: { url: "http://localhost:4096" },
    pid: 12,
    version: "2.2.6",
  };
  const source = sessionFactsSource(service);
  const write = hydratedFacts(writer.storage, source);
  const read = hydratedFacts(reader.storage, source);
  const key = "opcv2-ses_child";
  const row = {
    id: "ses_child",
    location: { directory: "/repo" },
    projectID: "p",
    parentID: "ses_owner",
    time: { created: 1, updated: 2, idle: 2 },
    outcome: "succeeded" as const,
    legacyAcknowledgement: null,
  };
  try {
    assertEquals(await read.read(key, signal), undefined);
    await write.remember([{
      ...row,
      metadata: { unrelated: "not a scalar fact" },
    }], signal);
    assertEquals(await read.read(key, signal), row);
    const restarted = hydratedFacts(
      reader.storage,
      sessionFactsSource({ ...service, pid: 13 }),
    );
    assertEquals(await restarted.read(key, signal), undefined);
    await write.forget(key, signal);
    assertEquals(await read.read(key, signal), undefined);
  } finally {
    await reader.close();
    await writer.close();
  }
});
