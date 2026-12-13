// SPDX-License-Identifier: LGPL-3.0-only
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { assertEquals, assertRejects } from "@std/assert";
import type { DigestPort, NativeReadLane } from "@otk/harness";
import { DigestNativeDb, OpencodeV1Adapter } from "@otk/harness-opencode-v1";
import { fromFileUrl } from "@std/path";
import { cfg } from "../../../tests/support/config.ts";
import { test } from "../../../tests/support/resources.ts";

test("V1 identity batches preserve default and background admission", async function v1IdentityAdmission() {
  const config = cfg();
  const signal = new AbortController().signal;
  const id = "opcv1-ses_one";
  const unexpected = () => {
    throw new Error("Unexpected digest operation");
  };
  const priorities: string[] = [];
  const digest: DigestPort = {
    start: unexpected,
    catalog: unexpected,
    read(kind, input, options) {
      assertEquals(kind, "identity.batch");
      assertEquals(input, { ids: [id] });
      assertEquals(options.signal, signal);
      priorities.push(options.priority);
      return Promise.resolve([] as never);
    },
    detail: unexpected,
    transcriptMetadata: unexpected,
    observe: unexpected,
    scope: unexpected,
    release: unexpected,
    deleted: unexpected,
    deleteIntent: unexpected,
    stop: () => Promise.resolve(),
  };
  const worker = withTestReports(
    OpencodeV1Adapter,
    config,
    testPublication(config.messages),
    unexpected,
    digest,
  );
  const native = withTestReports(
    OpencodeV1Adapter,
    config,
    testPublication(config.messages),
    () => Promise.resolve(Response.json({ id: "ses_one", directory: "/repo" })),
  );
  const lanes: NativeReadLane[] = [];
  const json = native.client.json.bind(native.client);
  native.client.json = (path, options) => {
    lanes.push(options.lane);
    return json(path, options);
  };
  try {
    for (const adapter of [worker, native]) {
      await adapter.core.identities([id], signal);
      await adapter.core.identities([id], signal, "background");
    }
    assertEquals(priorities, ["user", "background"]);
    assertEquals(lanes, ["interactive", "background"]);
  } finally {
    await worker.core.stop();
    await native.core.stop();
  }
});

test("native identities project only fresh keyed facts without content enrichment", async () => {
  const calls: string[] = [];
  const adapter = withTestReports(
    OpencodeV1Adapter,
    cfg(),
    testPublication(cfg().messages),
    (input) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      if (path.endsWith("/missing")) {
        return Promise.resolve(Response.json({ _tag: "SessionNotFoundError" }, {
          status: 404,
        }));
      }
      if (path.endsWith("/offline")) {
        return Promise.reject(
          new Error("offline"),
        );
      }
      return Promise.resolve(
        Response.json({
          id: path.split("/").at(-1),
          directory: "/fresh",
          parentID: "parent",
          revert: { messageID: "ignored" },
        }),
      );
    },
  );
  try {
    assertEquals(
      await adapter.core.identities([
        "opcv1-a",
        "opcv1-b",
        "opcv1-a",
        "opcv1-missing",
      ]),
      [
        { id: "opcv1-a", directory: "/fresh", parentID: "opcv1-parent" },
        { id: "opcv1-b", directory: "/fresh", parentID: "opcv1-parent" },
      ],
    );
    assertEquals(calls, ["/session/a", "/session/b", "/session/missing"]);
    await assertRejects(() => adapter.core.identities(["opcv1-offline"]));
    const before = calls.length;
    await assertRejects(() => adapter.core.identities(["clcv1-a"]));
    assertEquals(await adapter.core.identities([]), []);
    assertEquals(calls.length, before);
  } finally {
    await adapter.core.stop();
  }
});

test("SQLite identity validation is one narrow set query with native parent_id and no history", () => {
  const operations: string[] = [];
  const db = new DigestNativeDb(
    fromFileUrl(
      new URL(
        "../../../tests/fixtures/opencode1/history-1.18.34-v4.db",
        import.meta.url,
      ),
    ),
    (op) => operations.push(op),
  );
  try {
    const sample = db.catalog("", 2);
    operations.length = 0;
    const result = db.identities(sample.map((s) => s.id));
    assertEquals(
      result,
      sample.map(({ id, directory, parentID }) => ({
        id,
        directory,
        ...(parentID ? { parentID } : {}),
      })),
    );
    assertEquals(operations, ["identities"]);
    assertEquals(db.identities([]), []);
    assertEquals(operations, ["identities"]);
  } finally {
    db.close();
  }
});
