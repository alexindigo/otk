// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { decodeBase64, encodeBase64 } from "@std/encoding/base64";
import type { Harness } from "@otk/harness";
import { parseJson } from "@otk/json";
import {
  SAVED_BRANCH_CHUNK,
  type SavedBranchChunk,
  type SavedBranchSummary,
  sha256,
} from "@otk/protocol";
import { OtkDb, SavedBranches, savedBranchesMigrations } from "@otk/store";
import { RpcRegistry } from "../../../core/mod.ts";
import { registerSavedBranches } from "../../../core/features/saved-branches.ts";
import type { RequestExecution } from "../../../core/requests/types.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

function makeExecution(db: OtkDb, principal: string): RequestExecution {
  const signal = new AbortController().signal;
  return {
    principal,
    signal,
    key: {
      clientID: "test-client",
      key: crypto.randomUUID(),
      window: "test-window",
    },
    progress() {},
    beforeEffect: () => Promise.resolve(),
    checkpoint: () => Promise.resolve(),
    local: (run) => db.write(run),
  };
}

function minimalHarness(): Harness {
  return {
    name: "test",
    core: {
      snapshotMessages: () => Promise.reject(new Error("unused")),
    },
    capabilities: {
      history: {},
    },
  } as unknown as Harness;
}

test("savedBranches.draftChunk recovers from an interrupted multi-chunk draft append over RPC", async () => {
  const root = await fixture();
  const db = new OtkDb(root, [savedBranchesMigrations], { busyms: 0 });
  try {
    const saved = new SavedBranches(db);
    const rpc = new RpcRegistry(minimalHarness(), db);
    registerSavedBranches(rpc, minimalHarness(), saved);

    const principal = "alice";
    const profile = crypto.randomUUID();
    const branchId = crypto.randomUUID();
    const scope = { principal, profile: await sha256(profile) };

    const initialPayload = new TextEncoder().encode(
      JSON.stringify({ id: "branch-session" }),
    );
    saved.begin(scope, {
      id: branchId,
      session: "branch-session",
      boundary: "m1",
      created: 100,
      pending: false,
      witness: "stage",
    });
    saved.append(scope, branchId, 0, "session", 0, initialPayload, true);
    saved.finalize(scope, branchId, 1);

    const call = <T>(method: string, params: Record<string, unknown>) =>
      rpc.prepare(method, params).run(makeExecution(db, principal)) as Promise<
        T
      >;

    // Simulate a multi-chunk (>64 KiB) draft append interrupted after chunk 0 commits.
    const abandonedBytes = new TextEncoder().encode(
      JSON.stringify({ text: "A".repeat(SAVED_BRANCH_CHUNK + 128) }),
    );
    const abandonedEdit = crypto.randomUUID();
    await call<null>("savedBranches.draftChunk", {
      profile,
      id: branchId,
      ordinal: 1,
      offset: 0,
      type: "draft",
      data: encodeBase64(abandonedBytes.subarray(0, SAVED_BRANCH_CHUNK)),
      last: false,
      edit: abandonedEdit,
    });

    // Published summary and reads must not expose the incomplete draft.
    const before = await call<SavedBranchSummary | null>(
      "savedBranches.summary",
      { profile, id: branchId },
    );
    assertEquals(before?.records, 1);
    assertEquals(before?.bytes, initialPayload.byteLength);
    assertEquals(
      await call<SavedBranchChunk | null>("savedBranches.read", {
        profile,
        id: branchId,
        ordinal: 1,
        offset: 0,
      }),
      null,
    );

    // Mid-stream chunk from a different edit ID must still be rejected.
    await assertRejects(
      () =>
        call<null>("savedBranches.draftChunk", {
          profile,
          id: branchId,
          ordinal: 1,
          offset: SAVED_BRANCH_CHUNK,
          type: "draft",
          data: encodeBase64(abandonedBytes.subarray(SAVED_BRANCH_CHUNK)),
          last: true,
          edit: crypto.randomUUID(),
        }),
      Error,
      "Saved branch chunk out of order",
    );

    // A fresh multi-chunk addDraft (new edit UUID, offset 0) reclaims the abandoned staging.
    const replacement = {
      label: "Recovered",
      text: "B".repeat(SAVED_BRANCH_CHUNK + 256),
    };
    const replacementBytes = new TextEncoder().encode(
      JSON.stringify(replacement),
    );
    const replacementEdit = crypto.randomUUID();
    for (
      let offset = 0;
      offset < replacementBytes.length;
      offset += SAVED_BRANCH_CHUNK
    ) {
      const end = Math.min(
        replacementBytes.length,
        offset + SAVED_BRANCH_CHUNK,
      );
      await call<null>("savedBranches.draftChunk", {
        profile,
        id: branchId,
        ordinal: 1,
        offset,
        type: "draft",
        data: encodeBase64(replacementBytes.subarray(offset, end)),
        last: end === replacementBytes.length,
        edit: replacementEdit,
      });
    }

    const after = await call<SavedBranchSummary | null>(
      "savedBranches.summary",
      { profile, id: branchId },
    );
    assertEquals(after?.records, 2);
    assertEquals(
      after?.bytes,
      initialPayload.byteLength + replacementBytes.byteLength,
    );

    // Reconstruct record 1 through savedBranches.read and confirm exact content.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const parts: string[] = [];
    let readOffset = 0;
    for (;;) {
      const chunk = await call<SavedBranchChunk | null>("savedBranches.read", {
        profile,
        id: branchId,
        ordinal: 1,
        offset: readOffset,
      });
      if (!chunk) throw new Error("Expected published draft chunk");
      assertEquals(chunk.type, "draft");
      const bytes = decodeBase64(chunk.data);
      readOffset += bytes.length;
      parts.push(decoder.decode(bytes, { stream: !chunk.last }));
      if (chunk.last) break;
    }
    assertEquals(parseJson(parts.join("")), replacement);

    // Late chunk from the abandoned edit is cleanly rejected after publication.
    await assertRejects(
      () =>
        call<null>("savedBranches.draftChunk", {
          profile,
          id: branchId,
          ordinal: 1,
          offset: SAVED_BRANCH_CHUNK,
          type: "draft",
          data: encodeBase64(abandonedBytes.subarray(SAVED_BRANCH_CHUNK)),
          last: true,
          edit: abandonedEdit,
        }),
      Error,
      "Saved branch record out of order",
    );
  } finally {
    await db.close();
  }
});
