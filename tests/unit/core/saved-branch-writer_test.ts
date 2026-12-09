// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { Harness } from "@otk/harness";
import type { ContentSession, MessagePage } from "@otk/protocol";
import {
  requestReadProjections,
  type RequestRecord,
  SavedBranches,
} from "@otk/store";
import { registerSavedBranches } from "../../../core/features/saved-branches.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import { acknowledgedBranchValue } from "../../../core/storage/saved-branch-commands.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { tempDir, test } from "../../support/resources.ts";

const owner = { principal: "alice", profile: "profile" };
const id = "00000000-0000-4000-8000-000000000001";
const other = "00000000-0000-4000-8000-000000000002";
const session = "tstv1-branch";
const witness = {
  stage: "stage",
  boundary: "m1",
  epoch: "epoch",
  ids: ["m1"],
  revisions: { m1: 1 },
};
const branch = {
  id,
  session,
  boundary: witness.boundary,
  created: 1,
  pending: true,
  witness: JSON.stringify(witness),
};
const payload = Uint8Array.of(1, 2);

async function openBranches() {
  const writer = await openApplicationDurableStore({
    statePath: await tempDir("branches-worker-"),
    busyms: 0,
    reads: (queries) => ({
      requests: requestReadProjections(queries),
      branches: new SavedBranches(queries),
    }),
  });
  return {
    writer,
    read: writer.read.branches,
    requests: new DurableRequestRepository(writer),
  };
}

async function admit(
  requests: DurableRequestRepository,
  method: string,
  suffix = "",
) {
  const record: RequestRecord = {
    principal: owner.principal,
    client_id: "client",
    intent_key: method + suffix,
    window_id: "window",
    method,
    fingerprint: "a".repeat(64),
    execution: "local",
    state: "queued",
    seq: 1,
    accepted_at: 1,
    updated_at: 1,
    retention_until: 2 ** 48,
    dispatched_at: null,
    owner_run: null,
    scope_session: null,
    scope_directory: null,
    scope_resource: null,
    progress_code: null,
    progress_completed: null,
    progress_total: null,
    receipt_kind: null,
    receipt_json: null,
    error_code: null,
    error_retry: null,
    error_field: null,
    diagnostic_id: null,
  };
  const admitted = (await requests.admit(record, {
    id: record.window_id,
    expires_at: 2 ** 48,
  })).record;
  return await requests.transition(admitted, admitted.seq, {
    state: "running",
  });
}

test("named saved branch effects and receipts share a commit and WAL acknowledgement", async function savedBranchReceiptAtomicity() {
  const { writer, read, requests } = await openBranches();
  try {
    assertThrows(() => read.begin(owner, branch), Error, "durable worker");
    const begin = await admit(requests, "savedBranches.begin");
    const staging = requests.complete(
      { name: "savedBranches.begin", input: { owner, branch } },
      begin,
      begin.seq,
    );
    assertEquals(read.provisional(owner, id), undefined);
    assertEquals(requests.get(begin)?.state, "running");
    await staging;
    assertEquals(read.provisional(owner, id)?.records, 0);
    assertEquals(requests.get(begin)?.receipt_kind, "savedBranches.write");

    const draft = await admit(requests, "savedBranches.draftChunk");
    const input = { owner, id, ordinal: 0, offset: 0, payload, last: true };
    await assertRejects(() =>
      requests.complete(
        { name: "savedBranches.draftChunk", input },
        draft,
        draft.seq + 1,
      )
    );
    assertEquals(read.provisional(owner, id)?.records, 0);
    assertEquals(requests.get(draft)?.state, "running");
    await requests.complete(
      { name: "savedBranches.draftChunk", input },
      draft,
      draft.seq,
    );
    assertEquals(read.chunk(owner, id, 0, 0), undefined);

    await writer.execute({
      name: "savedBranches.stagePrompt",
      input: { owner, branch: { ...branch, id: other } },
    });
    await writer.execute({
      name: "savedBranches.appendCapture",
      input: { ...input, id: other, type: "session" },
    });
    const finishing = writer.execute({
      name: "savedBranches.finishPrompt",
      input: { owner, id: other, count: 1, drafts: 0 },
    });
    assertEquals(read.exactCopy(owner, session, witness), undefined);
    assertEquals((await finishing).value.id, other);
    const capture = await admit(requests, "savedBranches.capture");
    const capturing = requests.complete(
      {
        name: "savedBranches.capture",
        input: { owner, id, count: 1, drafts: 1 },
      },
      capture,
      capture.seq,
    );
    assertEquals(read.get(owner, other)?.records, 1);
    assertEquals((await capturing).value.id, other);
    assertEquals(read.chunk(owner, other, 1, 0)?.payload, payload);
    assertEquals(read.list(owner, session, 100).map((row) => row.id), [other]);
    assertEquals(read.get({ ...owner, profile: "another" }, other), undefined);
    assertEquals(requests.get(capture)?.receipt_kind, "savedBranches.capture");

    const remove = await admit(requests, "savedBranches.delete");
    await requests.complete(
      { name: "savedBranches.delete", input: { owner, id: other } },
      remove,
      remove.seq,
    );
    assertEquals(read.exactCopy(owner, session, witness), undefined);
    const refused = crypto.randomUUID();
    await writer.execute({
      name: "savedBranches.stagePrompt",
      input: { owner, branch: { ...branch, id: refused } },
    });
    await assertRejects(
      () =>
        writer.execute({
          name: "savedBranches.finishPrompt",
          input: { owner, id: refused, count: 0, drafts: 0 },
        }),
      Error,
      "The saved copy was deleted",
    );
    assertEquals(
      (await writer.execute({
        name: "savedBranches.reclaim",
        input: { owner, id: other },
      })).value,
      true,
    );
    assertEquals(
      read.stageWitness(owner, session, witness.boundary, witness.stage),
      JSON.stringify({ ...witness, deleted: 1 }),
    );
  } finally {
    await writer.close();
  }
});

test("legacy branch publication requires the validated ID and reuses the acknowledged import", async function legacyBranchReceipts() {
  const { read, writer, requests } = await openBranches();
  const legacy = { owner, legacyKey: "legacy-key", digest: "0".repeat(64) };
  try {
    const begin = await admit(requests, "savedBranches.importBegin");
    assertEquals(
      (await requests.complete(
        { name: "savedBranches.importBegin", input: { ...legacy, branch } },
        begin,
        begin.seq,
      )).value,
      { id, state: "staging" },
    );
    assertEquals(
      read.legacy(owner, legacy.legacyKey, legacy.digest)?.state,
      "staging",
    );
    for (const suffix of ["first", "duplicate"]) {
      const chunk = await admit(requests, "savedBranches.importChunk", suffix);
      await requests.complete(
        {
          name: "savedBranches.importChunk",
          input: { ...legacy, offset: 0, payload, last: true },
        },
        chunk,
        chunk.seq,
      );
    }
    const finish = await admit(requests, "savedBranches.importFinish");
    await assertRejects(
      () =>
        acknowledgedBranchValue(
          requests.complete(
            { name: "savedBranches.importFinish", input: legacy },
            finish,
            finish.seq,
          ),
        ),
      Error,
      "Invalid saved branch parameters",
    );
    assertEquals(read.get(owner, id), undefined);
    await requests.complete(
      {
        name: "savedBranches.importFinish",
        input: { ...legacy, validated: id },
      },
      finish,
      finish.seq,
    );
    assertEquals(read.chunk(owner, id, 0, 0)?.payload, payload);
    const repeat = await admit(requests, "savedBranches.importFinish", "retry");
    assertEquals(
      (await requests.complete(
        { name: "savedBranches.importFinish", input: legacy },
        repeat,
        repeat.seq,
      )).value,
      { id, state: "published" },
    );
  } finally {
    await writer.close();
  }
});

test("prompt branch capture waits for acknowledged publication and never repeats unknown writes", async function promptBranchWrites() {
  const { read, writer } = await openBranches();
  const current: ContentSession = {
    id: session,
    directory: "/p",
    projectID: "p",
    title: "branch",
    archived: false,
    time: { created: 1, updated: 2 },
    revert: { boundaryID: "m1", messageIDs: ["m1"], files: [] },
  };
  const page: MessagePage = {
    items: [{
      id: "m1",
      sessionID: session,
      role: "assistant",
      agent: "fixture",
      model: { provider: "fixture", model: "scripted" },
      time: { created: 1 },
      tokens: {
        input: 0,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      },
      cost: 0,
      interrupted: false,
      parts: [],
    }],
    session: current,
    sessionID: session,
    clock: { epoch: "epoch", seq: 1 },
    from: { epoch: "epoch", seq: 0 },
    version: { generation: 0, revision: 1 },
    older: null,
    catchup: [],
    turns: {},
    helpers: {},
    recovering: [],
    revisions: { m1: 1 },
  };
  const harness = {
    capabilities: { history: {} },
    core: {
      snapshotMessages: () => Promise.resolve(page),
      getSession: () => Promise.resolve(current),
    },
  } as unknown as Harness;
  const registry = new RpcRegistry(harness, undefined);
  const posted: string[] = [];
  const finish = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let loseAck = false;
  const preserve = registerSavedBranches(registry, harness, read, {
    async execute(command, lane) {
      posted.push(command.name);
      if (command.name === "savedBranches.finishPrompt") {
        finish.resolve();
        await release.promise;
        const pending = writer.execute(command, lane);
        if (loseAck) writer.terminate();
        return await pending;
      }
      return await writer.execute(command, lane);
    },
  });
  const work = {
    target: registry.context.sessionTarget(session),
    wait: <T>(result: Promise<T>) => result,
  };
  try {
    let accepted = false;
    const pending = preserve(owner, session, current.revert!, work).then((
      value,
    ) => accepted = value);
    await finish.promise;
    assertEquals(read.list(owner, session, 100), []);
    assertEquals(accepted, false);
    release.resolve();
    assertEquals(await pending, true);
    assertEquals(read.list(owner, session, 100)[0].records, 2);
    posted.length = 0;
    const second = { ...owner, profile: "other profile" };
    loseAck = true;
    const failure = await assertRejects(
      () => preserve(second, session, current.revert!, work),
      Error,
    );
    assertEquals(failure.name, "WriterUnavailable");
    assertEquals(posted, [
      "savedBranches.stagePrompt",
      "savedBranches.appendCapture",
      "savedBranches.appendCapture",
      "savedBranches.finishPrompt",
    ]);
    assertEquals(read.list(second, session, 100), []);
  } finally {
    release.resolve();
    await writer.close();
  }
});
