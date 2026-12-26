// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import type { Harness, HarnessSink } from "@otk/harness";
import type { FormRequest, QuestionRequest } from "@otk/protocol";
import { OtkDb, SessionOwners, sessionOwnersMigrations } from "@otk/store";
import {
  FormsFeature,
  register as registerForms,
} from "../../../core/features/forms.ts";
import { register as registerQuestions } from "../../../core/features/questions.ts";
import { IndexStore } from "../../../core/index/store.ts";
import { OwnershipMap } from "../../../core/index/ownership.ts";
import { InstanceRegistry } from "../../../core/instances.ts";
import { RequestHandles } from "../../../core/features/request-handles.ts";
import { startInstance } from "../../../core/service.ts";
import { RpcRegistry } from "../../../core/ws/registry.ts";
import { test } from "../../support/resources.ts";
import { fixture } from "./support.ts";

test("equal native input IDs route by their issued owner, and location forms aggregate across reconnect", async () => {
  const called: unknown[][] = [];
  function owner(instance: string) {
    const id = `tstv1-${instance}`;
    const question: QuestionRequest = {
      id: "same",
      sessionID: id,
      questions: [],
    };
    let forms: FormRequest[] = [{
      id: "same",
      title: instance,
      owner: { kind: "location", directory: "/shared" },
      directory: "/shared",
      fields: [],
    }];
    let sink!: HarnessSink;
    let notify = () => {};
    const harness = {
      core: {
        kind: "test",
        start: (value: HarnessSink) => {
          sink = value;
          sink.connection("connected");
          return Promise.resolve();
        },
        stop: () => Promise.resolve(),
      },
      capabilities: {
        questions: {
          listQuestions: () => Promise.resolve([question]),
          answerQuestion: (id: string, answer?: string[][]) => {
            called.push([instance, "question", id, answer]);
            return Promise.resolve();
          },
        },
        forms: {
          list: () => Promise.resolve(forms),
          watch: (listener: () => void) => {
            notify = listener;
            return () => {};
          },
          reply: (id: string) => {
            called.push([instance, "form.reply", id]);
            return Promise.resolve();
          },
          cancel: (id: string) => {
            called.push([instance, "form.cancel", id]);
            return Promise.resolve();
          },
        },
      },
    } as unknown as Harness;
    return {
      harness,
      id,
      question,
      sink: () => sink,
      clear: () => {
        forms = [];
        notify();
      },
    };
  }
  const a = owner("host"), b = owner("other");
  const instances = new InstanceRegistry(
    { id: "host", kind: "test" },
    a.harness,
  );
  const other = instances.add({ id: "other", kind: "test" }, b.harness);
  const db = new OtkDb(await fixture(), [sessionOwnersMigrations], {
    busyms: 5000,
  });
  const index = new IndexStore();
  const owners = new OwnershipMap(new SessionOwners(db), () => {});
  index.bindProjectOwners(owners, "host");
  const rpc = new RpcRegistry(a.harness, db);
  rpc.bindSessions(instances, owners);
  const handles = new RequestHandles(instances);
  registerQuestions(rpc, a.harness, handles);
  registerForms(rpc, a.harness, handles);
  const feature = new FormsFeature(a.harness.capabilities.forms!, (error) => {
    throw error;
  }, handles);
  const ops: unknown[] = [];
  const connections = {
    broadcast() {},
    transcriptInvalidated() {},
    content(_id: string, event: unknown) {
      ops.push(event);
    },
    publishHarness() {},
    connection() {},
    instanceConnection(instance: string, state: "connected" | "reconnecting") {
      feature.instanceConnection(instance, state);
    },
  };
  try {
    for (
      const [runtime, fixture] of [[instances.default, a], [other, b]] as const
    ) {
      await startInstance(
        runtime,
        index,
        owners,
        connections,
        [],
        false,
        handles,
      );
      owners.scope(runtime.publication()).claim(fixture.id);
      fixture.sink().content(fixture.id, {
        op: "question.upsert",
        request: fixture.question,
      });
    }
    const [qa] = await rpc.dispatch("question.list", {
      sessionID: a.id,
    }) as QuestionRequest[];
    const [qb] = await rpc.dispatch("question.list", {
      sessionID: b.id,
    }) as QuestionRequest[];
    assertNotEquals(qa.id, qb.id);
    assertEquals(ops, [{ op: "question.upsert", request: qa }, {
      op: "question.upsert",
      request: qb,
    }]);
    assertEquals(qb.sessionID, b.id);
    const frame = await feature.snapshot();
    if (frame.t !== "forms.pending") throw new Error("Expected form inventory");
    const [fa, fb] = frame.requests;
    assertEquals(frame.requests.map((row) => row.title), ["host", "other"]);
    assertNotEquals(fa.id, fb.id);
    assertNotEquals(fa.id, qa.id);
    assertEquals(feature.locations(), { "/shared": 2 });
    a.sink().connection("reconnecting");
    await rpc.dispatch("question.reply", {
      requestID: qb.id,
      answers: [["answer"]],
    });
    await rpc.dispatch("form.reply", { requestID: fb.id, answer: {} });
    await assertRejects(() =>
      rpc.dispatch("question.reject", { requestID: "same" })
    );
    await assertRejects(() =>
      rpc.dispatch("question.reject", { requestID: fb.id })
    );
    a.clear();
    a.sink().connection("connected");
    const reconnected = await feature.snapshot();
    if (reconnected.t !== "forms.pending") {
      throw new Error("Expected form inventory");
    }
    assertEquals(reconnected.requests, [fb]);
    assertEquals((reconnected.revision ?? 0) > (frame.revision ?? 0), true);
    assertEquals(feature.locations(), { "/shared": 1 });
    await rpc.dispatch("form.cancel", { requestID: fb.id });
    await rpc.dispatch("question.reject", { requestID: qa.id });
    assertEquals(called, [
      ["other", "question", "same", [["answer"]]],
      ["other", "form.reply", "same"],
      ["other", "form.cancel", "same"],
      ["host", "question", "same", undefined],
    ]);
  } finally {
    feature.close();
    await Promise.all(
      [...instances.values()].map((instance) => instance.stop()),
    );
    await db.close();
  }
});
