// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { ContentOp } from "@otk/protocol";
import { createTranscriptProjection } from "@otk/client";
import { testPublication } from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { requestFailureFacts } from "../request-failure.ts";
import { Transcript } from "../transcript.ts";
import type { V2Client } from "../client.ts";

const sid = "opcv2-ses_fixture";
const deltas = 40;

/** A V2 transcript counting durable retains and held invalidations. */
function fixture(subscribed: boolean) {
  const projection = createTranscriptProjection();
  const published: ContentOp[] = [];
  const retained: { input: string }[] = [];
  const repairs: string[] = [];
  const publication = testPublication(cfg().messages);
  // Retained input keys its body by a symbol; keep the body's text.
  publication.bindRetention((_id, input) =>
    retained.push({
      input: JSON.stringify(
        Object.getOwnPropertySymbols(input).map((key) =>
          (input as Record<symbol, unknown>)[key]
        ),
      ),
    })
  );
  const transcript = new Transcript({
    publication,
    client: () =>
      ({
        read: () => Promise.reject(new Error("No native read permitted")),
        failureFacts: requestFailureFacts,
      }) as unknown as V2Client,
    policy: cfg().messages,
    sequence: () => Promise.resolve(8),
    facts: (input) =>
      Promise.resolve({
        source: "sql:fixture",
        metadata: { boundaries: [] },
        contexts: Object.fromEntries(
          input.messages.map((id) => [id, { order: 8 }]),
        ),
      }),
    content: (_id, op) => {
      published.push(op);
      projection.apply(op);
    },
    diagnostic(error) {
      throw error;
    },
    invalidated() {},
    heldRepair: (_id, target) => repairs.push(target.kind),
  });
  if (subscribed) transcript.subscriptions(sid, 1);
  const event = (type: string, data: Record<string, unknown>, n: number) =>
    transcript.event({
      type: `session.compaction.${type}`,
      // The start's ID names the native compaction record.
      id: type === "started" ? "evt_compaction" : `evt_${type}_${n}`,
      created: n,
      data: { sessionID: "ses_fixture", reason: "auto", ...data },
    });
  const compaction = (ops: readonly ContentOp[]) =>
    ops.flatMap((op) =>
      op.op === "message.upsert" && op.message.id.includes("compaction")
        ? [op.message]
        : []
    );
  return {
    transcript,
    published,
    retained,
    repairs,
    event,
    compaction,
  };
}

Deno.test("compaction deltas publish live but retain only lifecycle records", async () => {
  const f = fixture(true);
  try {
    await f.event("started", {}, 1);
    let text = "";
    for (let n = 0; n < deltas; n++) {
      const chunk = `part${n} `;
      text += chunk;
      await f.event("delta", { text: chunk }, 2 + n);
    }
    const live = f.compaction(f.published);
    // The live summary grows with every delta.
    assertEquals(live.length, deltas + 1);
    assert(JSON.stringify(live.at(-1)).includes(text.trim()));
    await f.event("ended", { text: "final summary" }, 100);
    // Start and end are durable; the deltas are not.
    const durable = f.retained.filter(({ input }) =>
      input.includes("compaction")
    );
    assertEquals(durable.length, 2);
    assert(durable.at(-1)!.input.includes("final summary"));
    assertEquals(f.repairs, []);
  } finally {
    await f.transcript.stop();
  }
});

Deno.test("compaction failure retains start and failure without retaining deltas", async () => {
  const f = fixture(true);
  try {
    await f.event("started", {}, 1);
    for (let n = 0; n < deltas; n++) {
      await f.event("delta", { text: `part${n} ` }, 2 + n);
    }
    await f.event("failed", { error: { message: "context overflow" } }, 100);
    const durable = f.retained.filter(({ input }) =>
      input.includes("compaction")
    );
    assertEquals(durable.length, 2);
    assert(durable.at(-1)!.input.includes("context overflow"));
    assertEquals(f.repairs, []);
  } finally {
    await f.transcript.stop();
  }
});

Deno.test("an unviewed compaction invalidates its held preview once, then at the end", async () => {
  const f = fixture(false);
  try {
    await f.event("started", {}, 1);
    for (let n = 0; n < deltas; n++) {
      await f.event("delta", { text: `part${n} ` }, 2 + n);
    }
    assertEquals(f.repairs, ["compaction"]);
    await f.event("ended", { text: "final summary" }, 100);
    assertEquals(f.repairs, ["compaction", "compaction"]);
    assertEquals(f.retained.length, 0);
  } finally {
    await f.transcript.stop();
  }
});

Deno.test("parking mid-compaction invalidates the stale preview once", async () => {
  const f = fixture(true);
  try {
    await f.event("started", {}, 1);
    for (let n = 0; n < deltas; n++) {
      await f.event("delta", { text: `viewed${n} ` }, 2 + n);
    }
    f.transcript.subscriptions(sid, 0);
    for (let n = 0; n < deltas; n++) {
      await f.event("delta", { text: `parked${n} ` }, 100 + n);
    }
    // The held running preview is no longer shown as current.
    assertEquals(f.repairs, ["compaction"]);
    // Viewing again and parking again makes a retained window stale again.
    f.transcript.subscriptions(sid, 1);
    f.transcript.subscriptions(sid, 0);
    await f.event("delta", { text: "again" }, 200);
    await f.event("delta", { text: "again" }, 201);
    assertEquals(f.repairs, ["compaction", "compaction"]);
    const durable = f.retained.filter(({ input }) =>
      input.includes("compaction")
    );
    assertEquals(durable.length, 1);
  } finally {
    await f.transcript.stop();
  }
});
