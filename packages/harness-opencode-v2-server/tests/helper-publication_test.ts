// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import type { NativeMetadata } from "../native-metadata.ts";
import {
  OpencodeV2TranscriptDigestSink,
  type V2DigestStorage,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import type { V2Client } from "../client.ts";
import type { HelperAggregate } from "../transcript-reads.ts";
import { cfg } from "../../../tests/support/config.ts";

Deno.test("V2 helper revalidation publishes only semantic changes, not scan generations", async () => {
  const db = new DatabaseSync(":memory:");
  for (const migration of opencodeV2DigestMigrations.migrations) {
    db.exec(await Deno.readTextFile(migration.sql));
  }
  let saved: ReturnType<V2DigestStorage["read"]>;
  const publications: Parameters<V2DigestStorage["write"]>[1][] = [];
  let available = true, count = 0, idle = 0, title = "Helper";
  let current: HelperAggregate["current"];
  const client = {
    service: { pid: 1 },
    read: <T>(run: (api: unknown) => Promise<T>) =>
      run({
        message: { list: () => Promise.resolve({ data: [], cursor: {} }) },
        session: {
          get: () =>
            Promise.resolve({
              id: "ses_helper",
              title,
              projectID: "p",
              location: { directory: "/repo" },
              time: { created: 1, updated: 2, idle },
            }),
        },
      }),
  } as unknown as V2Client;
  const sink = new OpencodeV2TranscriptDigestSink(
    cfg().digest,
    {
      sql: db,
      read: () => saved,
      turn: () => undefined,
      known: () => [],
      transaction: (run) => run(),
      write: (metadata: NativeMetadata, delta) => {
        saved = {
          metadata,
          summary: delta.summary,
          deleted: delta.deleted,
          helper: delta.helper === undefined
            ? saved?.helper
            : delta.helper ?? undefined,
        };
        publications.push(delta);
      },
      publish() {},
      diagnostic(_id, error) {
        throw error;
      },
    },
    {},
    {
      prepare: () => Promise.resolve({ client }),
      native: () => undefined,
      check: (signal) => signal.throwIfAborted(),
    },
  );
  let pages = 0;
  sink.transcript.sqlHeaders = () =>
    available
      ? pages-- > 0
        ? [{ id: "msg_helper", type: "assistant", seq: pages, created: 1 }]
        : []
      : undefined;
  sink.transcript.helperAggregates = () =>
    available
      ? [{
        messageID: "msg_helper",
        toolCount: count,
        ...(current
          ? { current: { ...current, startedAt: current.startedAt ?? 1 } }
          : {}),
      }]
      : undefined;
  const scan = async () => {
    sink.invalidateHelper("opcv2-ses_helper");
    let cursor: string | undefined;
    do {
      cursor = await sink.step(
        {
          sessionID: "opcv2-ses_helper",
          provider: sink.identity,
          updated: 2,
          revision: 0,
          projection: "helper",
          cursor,
        },
        { rows: 1, until: Infinity },
        new AbortController().signal,
      );
    } while (cursor);
  };
  try {
    await scan();
    assertEquals(publications.length, 1);
    assertEquals(saved!.helper, JSON.parse(JSON.stringify(saved!.helper)));
    await scan();
    assertEquals(publications.length, 1);
    assertEquals(sink.requestHelper("opcv2-ses_helper", false), false);
    pages = 3;
    const beforeRepeat = structuredClone(saved);
    await scan();
    assertEquals(
      publications.length,
      1,
      "unchanged multi-chunk helper passes publish nothing",
    );
    assertEquals(saved, beforeRepeat);
    count = 1;
    await scan();
    assertEquals(saved?.helper?.revision, 2);
    current = { name: "read", title: "First", startedAt: 1 };
    await scan();
    current = { ...current, title: "Changed" };
    await scan();
    idle = 5;
    await scan();
    assertEquals(saved?.helper?.revision, 5);
    const progress = saved?.helper?.progress;
    assertEquals(
      progress?.state === "known" ? progress.value.time?.end : undefined,
      5,
    );
    const viewed = await sink.helperProgress(
      "opcv2-ses_helper",
      new AbortController().signal,
    );
    assertEquals(
      viewed.progress.state === "known"
        ? viewed.progress.value.time
        : undefined,
      { start: 1, end: 5 },
    );
    assertEquals(
      viewed.progress.state === "known" && viewed.progress.final,
      true,
    );
    assertEquals(
      viewed.progress.state === "known" &&
        viewed.progress.witness.source.endsWith("connection:0"),
      true,
    );
    assertEquals(
      "time" in viewed,
      false,
      "Helper time belongs inside the result, not beside it",
    );
    await scan();
    assertEquals(publications.length, 5);
    const retained = structuredClone(saved?.helper?.progress);
    available = false;
    await scan();
    assertEquals(saved?.helper?.state, "unavailable");
    assertEquals(
      saved?.helper?.progress,
      retained,
      "source outage retains the coherent count/current/time result",
    );
    await scan();
    assertEquals(publications.length, 6);
    available = true;
    await scan();
    assertEquals(saved?.helper?.state, "ready");
    assertEquals(saved?.helper?.revision, 7);
    title = "Renamed";
    await scan();
    assertEquals(saved?.metadata.title, title);
    assertEquals(saved?.helper?.revision, 7);
    assertEquals(publications.length, 8);
    assertEquals(
      publications.at(-1)?.helper,
      undefined,
      "metadata-only changes omit the unchanged helper key",
    );
    await scan();
    assertEquals(publications.length, 8);
    const sourceRetained = structuredClone(saved?.helper?.progress);
    sink.transcript.helperProgress = () => {
      sink.connection(1);
      return Promise.resolve(saved!.helper!);
    };
    await assertRejects(
      () =>
        sink.helperProgress("opcv2-ses_helper", new AbortController().signal),
      Error,
      "V2 helper source changed",
    );
    assertEquals(saved?.helper?.progress, sourceRetained);
    for (const publication of publications) {
      if (!publication.helper) continue;
      assertEquals(
        publication.helper,
        JSON.parse(JSON.stringify(publication.helper)),
      );
    }
  } finally {
    await sink.close();
    db.close();
  }
});
