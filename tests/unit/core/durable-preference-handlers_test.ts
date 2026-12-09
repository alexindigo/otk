// SPDX-License-Identifier: LGPL-3.0-only
import {
  assert,
  assertEquals,
  assertRejects,
  assertStrictEquals,
} from "@std/assert";
import type { Harness } from "@otk/harness";
import {
  DEFAULT_PREFS,
  disclosureLayoutField,
  LAYOUT_SUPERSEDED,
  type Preferences,
  type RequestEvent,
  type ServerFrame,
} from "@otk/protocol";
import {
  Frecency,
  Prefs,
  requestReadProjections,
  type WriterPublication,
} from "@otk/store";
import {
  frecencyOptions,
  register as registerFrecency,
} from "../../../core/features/frecency.ts";
import { register as registerLayout } from "../../../core/features/layout.ts";
import { layoutCommits } from "../../../core/features/layout-commits.ts";
import {
  prefsOptions,
  register as registerPrefs,
} from "../../../core/features/prefs.ts";
import { RequestCoordinator } from "../../../core/requests/coordinator.ts";
import { DurableRequestRepository } from "../../../core/requests/durable-repository.ts";
import { DurableStorageRequests } from "../../../core/requests/storage.ts";
import type { ApplicationWrite } from "../../../core/storage/durable-commands.ts";
import { openApplicationDurableStore } from "../../../core/storage/durable-store.ts";
import {
  acknowledgedPreferenceValue,
  projectPreferenceAcks,
} from "../../../core/storage/preference-acks.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { cfg } from "../../support/config.ts";
import { bounded, tempDir, test } from "../../support/resources.ts";

test("serving preference handlers complete through the real writer", async function servingPreferenceHandlers() {
  const layoutEpoch = "worker-layout-epoch";
  let apply: (publication: WriterPublication<ApplicationWrite>) => undefined;
  const store = await openApplicationDurableStore({
    statePath: await tempDir("serving-preferences-"),
    busyms: 0,
    layoutEpoch,
    reads(queries) {
      const prefs = new Prefs(queries, prefsOptions);
      const frecency = new Frecency(queries, frecencyOptions);
      apply = projectPreferenceAcks({ layoutEpoch }, prefs, frecency);
      return { prefs, frecency, requests: requestReadProjections(queries) };
    },
    apply: (ack) => apply(ack),
  });
  const { prefs, frecency } = store.read;
  const directory = "/checkout";
  const sessionID = "tstv1-two";
  const harness = {
    core: {
      identities: (ids: string[]) =>
        Promise.resolve(ids.map((id) => ({ id, directory }))),
    },
  } as Harness;
  const rpc = new RpcRegistry(harness, undefined);
  registerPrefs(rpc, harness, prefs);
  registerLayout(rpc, prefs);
  const source = registerFrecency(rpc, harness, frecency);
  const observed: ServerFrame[] = [];
  const sequence: string[] = [];
  const stopPrefs = prefs.listen((value) => {
    sequence.push("prefs");
    observed.push({
      t: "prefs",
      prefs: value,
      layoutCommits: layoutCommits(prefs),
    });
  });
  source.listen((frame) => {
    sequence.push("frecency.patch");
    observed.push(frame);
  });
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const completed: string[] = [];
  const receipts = new DurableStorageRequests(
    new DurableRequestRepository({
      read: store.read,
      async execute(command, lane) {
        if (!command.name.startsWith("requests.")) completed.push(command.name);
        if (
          command.name === "prefs.completeSet" &&
          command.input.keyName === "theme"
        ) {
          dispatched.resolve();
          await release.promise;
        }
        return await store.execute(command, lane);
      },
    }),
  );
  const requests = new RequestCoordinator({
    registry: rpc,
    receipts,
    policy: cfg().requests,
  });
  const clientID = crypto.randomUUID();
  async function submit(method: string, params: unknown) {
    const ref = {
      id: crypto.randomUUID(),
      key: crypto.randomUUID(),
      clientID,
      window: requests.window().id,
    };
    const frames: RequestEvent[] = [];
    await requests.accept("user", {
      t: "request",
      method,
      ref,
      params,
    }, {
      send(event) {
        frames.push(event);
        if (event.t === "request.result") sequence.push(event.t);
      },
      lease: {
        id: "fixture",
        signal: new AbortController().signal,
        defer() {},
      },
    });
    const key = {
      principal: "user",
      client_id: ref.clientID,
      intent_key: ref.key,
    };
    return { ref, frames, key };
  }
  async function success(method: string, params: unknown) {
    const { ref, frames, key } = await submit(method, params);
    await requests.idle();
    const result = frames.at(-1);
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify(result),
    );
    assertEquals(receipts.get(key)?.state, "succeeded");
    assertEquals(result.seq, receipts.get(key)?.seq);
    return { ref, result: result.outcome.result, key };
  }
  async function rejection(
    method: string,
    params: unknown,
    code: string,
    retry: string,
  ) {
    const { frames } = await submit(method, params);
    await requests.idle();
    const result = frames.at(-1);
    assert(
      result?.t === "request.result" && !result.outcome.ok,
      JSON.stringify(result),
    );
    assertEquals([result.outcome.error.code, result.outcome.error.retry], [
      code,
      retry,
    ]);
  }
  try {
    await requests.start();
    assertEquals(layoutCommits(prefs), {
      epoch: layoutEpoch,
      fields: {},
      continuity: {
        leftCollapsed: null,
        rightCollapsed: null,
        rightView: null,
      },
    });
    const setting = await submit("prefs.set", {
      key: "theme",
      value: "otk-light",
    });
    await bounded("preference command submission", dispatched.promise);
    assertEquals(receipts.get(setting.key)?.state, "running");
    assertEquals(await rpc.dispatch("prefs.get", {}), DEFAULT_PREFS);
    assertEquals(sequence, []);
    release.resolve();
    await requests.idle();
    const result = setting.frames.at(-1);
    assert(
      result?.t === "request.result" && result.outcome.ok,
      JSON.stringify(result),
    );
    assertEquals(result.outcome.result, {
      ...DEFAULT_PREFS,
      theme: "otk-light",
    });
    assertEquals(result.outcome.result, await rpc.dispatch("prefs.get", {}));
    assertEquals(receipts.get(setting.key)?.receipt_kind, "preferences");
    assertEquals(sequence, ["prefs", "request.result"]);

    const expectedLayout = { epoch: layoutEpoch, order: 0 };
    const patch = await success("layout.patch", {
      leftCollapsed: true,
      expectedLayout,
    });
    const first = observed.at(-1);
    assert(first?.t === "prefs");
    assertEquals(first.prefs, patch.result);
    assertEquals(first.layoutCommits?.fields.leftCollapsed, {
      order: 1,
      request: { clientID, key: patch.ref.key },
    });
    const firstContinuity = first.layoutCommits?.continuity;
    assertEquals(typeof firstContinuity?.leftCollapsed?.token, "string");
    assertEquals(firstContinuity?.leftCollapsed?.request, {
      clientID,
      key: patch.ref.key,
    });
    const target = { sidecarId: "local", directory };
    const tree = {
      sidecarId: "local",
      kind: "session",
      id: sessionID,
    } as const;
    await success("layout.project", {
      ...target,
      collapsed: true,
      expectedLayout,
    });
    await success("layout.tree", { ...tree, collapsed: true, expectedLayout });
    const location = await success("layout.location", { ...target, sessionID });
    assertEquals(layoutCommits(prefs).continuity, firstContinuity);
    assertEquals(
      (location.result as Preferences).shellLayout.projectLocations,
      [{ ...target, sessionID }],
    );
    assertEquals(
      layoutCommits(prefs).fields[disclosureLayoutField(target)]?.order,
      2,
    );
    assertEquals(
      layoutCommits(prefs).fields[disclosureLayoutField(tree)]?.order,
      3,
    );
    const overwrite = await success("prefs.set", {
      key: "shellLayout",
      value: DEFAULT_PREFS.shellLayout,
    });
    assertEquals(layoutCommits(prefs).fields.leftCollapsed, {
      order: 4,
      request: { clientID, key: overwrite.ref.key },
    });
    const beforeRejections = observed.length;
    await rejection(
      "layout.patch",
      { leftCollapsed: true, expectedLayout },
      LAYOUT_SUPERSEDED,
      "none",
    );
    await rejection(
      "layout.patch",
      { leftWidth: 199 },
      "request.params",
      "new-intent",
    );
    await rejection(
      "frecency.bump",
      { sessionID, path: "file\0.ts" },
      "request.params",
      "new-intent",
    );
    assertEquals(observed.length, beforeRejections);

    const bump = await success("frecency.bump", {
      sessionID,
      path: "src/../file.ts",
    });
    assertEquals(bump.result, null);
    const bumpRow = receipts.get(bump.key)!;
    assertEquals(bumpRow.receipt_kind, "frecency-bumped");
    const entries = [{
      path: `${directory}/file.ts`,
      score: 1,
      last: JSON.parse(bumpRow.receipt_json!).time,
    }];
    assertEquals(await rpc.dispatch("frecency.list", { directory }), {
      directory,
      revision: 1,
      entries,
    });
    assertEquals(observed.at(-1), {
      t: "frecency.patch",
      directory,
      revision: 1,
      upsert: entries,
      remove: [],
    });
    assertEquals(sequence.slice(-2), ["frecency.patch", "request.result"]);
    assertEquals(completed, [
      "prefs.completeSet",
      "layout.patch",
      "layout.project",
      "layout.tree",
      "layout.location",
      "prefs.completeSet",
      "layout.patch",
      "layout.patch",
      "frecency.completeBump",
      "frecency.completeBump",
    ]);
  } finally {
    release.resolve();
    stopPrefs();
    source.close?.();
    await requests.stop();
    await store.close();
  }
});

test("missing preference acknowledgement cannot masquerade as rollback", async function preserveUnknownAcknowledgement() {
  const lost = Object.assign(new Error(LAYOUT_SUPERSEDED), {
    name: "WriterUnavailable",
  });
  assertStrictEquals(
    await assertRejects(() =>
      acknowledgedPreferenceValue(Promise.reject(lost), prefsOptions.invalid)
    ),
    lost,
  );
});
