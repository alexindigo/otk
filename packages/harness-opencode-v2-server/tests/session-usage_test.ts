// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { derivedValue } from "../native-derived.ts";
import { DatabaseSync } from "node:sqlite";
import {
  OpencodeV2TranscriptDigestSink,
  type V2DigestStorage,
} from "../digest.ts";
import { opencodeV2DigestMigrations } from "../digest-migrations.ts";
import type { V2Client } from "../client.ts";
import { cfg } from "../../../tests/support/config.ts";

const zero = {
  input: 0,
  output: 0,
  reasoning: 0,
  cache: { read: 0, write: 0 },
};
const unknown = {
  input: null,
  output: null,
  reasoning: null,
  cache: { read: null, write: null },
};
for (
  const example of [
    { name: "empty session", replies: [], known: false },
    { name: "all unknown replies", replies: [{}, {}], known: false },
    {
      name: "reported nonzero cost among unknown replies",
      replies: [{}, { cost: 2, tokens: zero }],
      known: true,
      nativeCost: 2,
    },
    {
      name: "reported zero cost among unknown replies",
      replies: [{}, { cost: 0 }],
      known: true,
    },
    {
      name: "reported zero tokens among unknown replies",
      replies: [{}, { tokens: zero }],
      known: true,
    },
    {
      name: "native internal charges remain separate from reply usage",
      replies: [{ cost: 1, tokens: zero }],
      known: true,
      nativeCost: 9,
    },
  ]
) {
  Deno.test(`V2 session usage requires reported constituent usage: ${example.name}`, async () => {
    const db = new DatabaseSync(":memory:"),
      deltas: Parameters<V2DigestStorage["write"]>[1][] = [];
    for (const migration of opencodeV2DigestMigrations.migrations) {
      db.exec(await Deno.readTextFile(migration.sql));
    }
    const rows: Record<string, unknown>[] = example.replies.map((
      usage,
      index,
    ) => ({
      id: `msg_${index}`,
      type: "assistant",
      time: { created: 1, completed: 2 },
      model: { providerID: "fake", id: "scripted" },
      content: [],
      ...usage,
    }));
    if (rows.length) {
      rows.push({
        id: "user",
        type: "user",
        text: "One turn",
        time: { created: 0 },
      });
    }
    const nativeCost = example.nativeCost ?? 0;
    const api = {
      session: {
        get: () =>
          Promise.resolve({
            id: "ses_usage",
            projectID: "p",
            location: { directory: "/repo" },
            time: { created: 1, updated: 2 },
            cost: nativeCost,
            tokens: zero,
          }),
      },
      message: { list: () => Promise.resolve({ data: rows, cursor: {} }) },
    };
    const client = {
      service: { pid: 1 },
      read: <T>(run: (value: unknown) => Promise<T>) => run(api),
    } as unknown as V2Client;
    const sink = new OpencodeV2TranscriptDigestSink(
      cfg().digest,
      {
        sql: db,
        read: () => undefined,
        turn: () => undefined,
        known: () => [],
        transaction: (run) => run(),
        write: (_metadata, delta) => {
          deltas.push(delta);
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
    try {
      await sink.step(
        {
          sessionID: "opcv2-ses_usage",
          provider: sink.identity,
          updated: 2,
          revision: 0,
        },
        { rows: 20, until: Infinity },
        new AbortController().signal,
      );
      const total = derivedValue(deltas.at(-1)?.summary.total);
      assert(total);
      assertEquals(total.cost, example.known ? nativeCost : null);
      assertEquals(total.tokens, example.known ? zero : unknown);
      const detail = await sink.detail(
        "opcv2-ses_usage",
        "user",
        new AbortController().signal,
      );
      assertEquals(detail.summary.calls, example.replies.length);
      assertEquals(
        detail.summary.cost,
        example.replies.some((reply) => "cost" in reply)
          ? example.replies.reduce(
            (sum, reply) => sum + ("cost" in reply ? reply.cost as number : 0),
            0,
          )
          : null,
      );
      assertEquals(
        detail.summary.tokens,
        example.replies.some((reply) => "tokens" in reply) ? zero : unknown,
      );
      assertEquals(
        derivedValue(deltas.at(-1)?.turns.upsert.user),
        example.replies.length ? detail.summary : undefined,
      );
      if (example.name === "all unknown replies") {
        assertEquals(detail.calls[0].cost, null);
        assertEquals(detail.calls[0].tokens, unknown);
      }
    } finally {
      await sink.close();
      db.close();
    }
  });
}
