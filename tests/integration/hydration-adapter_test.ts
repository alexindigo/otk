// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { OpencodeV1Adapter } from "@otk/harness-opencode-v1";
import { OpencodeV2ServerAdapter } from "@otk/harness-opencode-v2-server";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { cfg } from "../support/config.ts";
import { nativeVersion } from "../support/native.ts";
import { nativeBehavior, nativeDigest } from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, test } from "../support/resources.ts";
import { testPublication } from "../support/transcript-publication.ts";

test(`M: native ${nativeVersion} proves metadata-only directory, session and family coverage`, async () => {
  const { oc } = await nativeBehavior();
  const parent = await oc.createSession("Catalog parent");
  const other = await oc.createSession("Catalog independent root");
  const directory = oc.directory + "/moved";
  await Deno.mkdir(directory);
  const child = oc.kind === "opencode-v1"
    ? await oc.session<{ id: string; nativeID: string }>("/session", {
      method: "POST",
      directory,
      body: { title: "Catalog moved child", parentID: parent.id },
    })
    : await (async () => {
      const row = await oc.api.session.create({
        parentID: parent.nativeID,
        title: "Catalog moved child",
      });
      await oc.api.session.move({ sessionID: row.id, directory });
      await waitFor(
        () => oc.api.session.get({ sessionID: row.id }),
        (value) => value.location.directory === directory,
      );
      return { id: `opcv2-${row.id}`, nativeID: row.id };
    })();

  const settings = cfg();
  const policy = { ...settings.digest, background: false, idlems: 60_000 };
  const bridge = new DigestBridge({
    ...nativeDigest(oc),
    statePath: oc.root + "/metadata-proof",
    policy,
    publish() {},
  });
  const publication = testPublication(settings.messages);
  const harness = oc.kind === "opencode-v1"
    ? new OpencodeV1Adapter(
      {
        ...settings,
        digest: policy,
        harness: { ...settings.harness, url: oc.url, db: oc.db },
      },
      publication,
      fetch,
      bridge,
    )
    : new OpencodeV2ServerAdapter(
      {
        serviceFile: oc.serviceFile,
        harness: settings.harness,
        messages: settings.messages,
        digest: policy,
      },
      publication,
      undefined,
      undefined,
      fetch,
      bridge,
    );
  resources().defer("metadata proof adapter and worker", async () => {
    try {
      await harness.core.stop();
    } finally {
      await bridge.stop();
    }
  });
  let boot = false;
  await harness.core.start({
    connection() {},
    indexReset() {},
    indexUpsert() {},
    indexRemove() {},
    content() {},
    bootstrapComplete: () => {
      boot = true;
    },
    invalidate() {},
  });
  await waitFor(() => boot, Boolean);

  const list = harness.core.listSessionMetadata?.bind(harness.core);
  assert(list);
  assertEquals(harness.core.metadataCoverage, true);
  const scope = { kind: "directory", directory: oc.directory } as const;
  const first = await list({ scope, limit: 1 });
  assertEquals(first.rows.length, 1);
  assertEquals(
    first.coverage,
    "unproven",
    "One row cannot prove a two-row set",
  );
  assert(first.cursor, "The first page must retain its continuation");
  const last = await list({ scope, limit: 1, cursor: first.cursor });
  assertEquals(last.coverage, "proven", "Normal pinned directory coverage");
  assertEquals(last.cursor, undefined);
  assertEquals(
    [...first.rows, ...last.rows].map(({ id }) => id).sort(),
    [parent.id, other.id].sort(),
  );
  for (const row of [...first.rows, ...last.rows]) {
    const nativeID = [parent, other].find((entry) => entry.id === row.id)!
      .nativeID;
    const { time } = oc.kind === "opencode-v1"
      ? await oc.request<{ time: { updated: number } }>(`/session/${row.id}`)
      : await oc.api.session.get({ sessionID: nativeID });
    assert(
      typeof time.updated === "number" || typeof time.updated === "string",
    );
    assertEquals(
      row.timeUpdated,
      typeof time.updated === "number"
        ? time.updated
        : Date.parse(time.updated),
    );
  }

  const exact = await list({
    scope: { kind: "session", sessionID: parent.id },
    limit: 2,
  });
  assertEquals(exact.coverage, "proven", "Normal pinned keyed coverage");
  assertEquals(exact.rows.map(({ id }) => id), [parent.id]);
  assertEquals(exact.cursor, undefined);

  const family = await list({
    scope: { kind: "children", parentID: parent.id },
    limit: 2,
  });
  assertEquals(family.coverage, "proven", "Normal pinned family coverage");
  assertEquals(
    family.rows.map(({ id, directory, parentID }) => ({
      id,
      directory,
      parentID,
    })),
    [{ id: child.id, directory, parentID: parent.id }],
  );
  assertEquals(family.cursor, undefined);

  const all = await list({ limit: 4 });
  assertEquals(all.coverage, "proven", "Normal pinned catalog coverage");
  assertEquals(
    all.rows.map(({ id }) => id).sort(),
    [
      parent.id,
      other.id,
      child.id,
    ].sort(),
  );
  assertEquals(all.cursor, undefined);

  const empty = await list({
    scope: { kind: "children", parentID: other.id },
    limit: 1,
  });
  assertEquals(empty, { rows: [], coverage: "proven" });
});
