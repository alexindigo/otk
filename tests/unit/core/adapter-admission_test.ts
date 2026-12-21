// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import { type IndexMetadata, OperationFailure } from "@otk/protocol";
import {
  classifyInstanceIdle,
  evaluateAdapterDisable,
} from "../../../core/features/adapter-admission.ts";
import { SessionSupervision } from "../../../core/index/supervision.ts";
import { InstanceRuntime } from "../../../core/instances.ts";
import { noHarness } from "../../../harness-selection.ts";

function owner(id = "fixture", kind = "fixture") {
  return new InstanceRuntime({ id, kind, label: id }, noHarness);
}

const session: IndexMetadata = {
  id: "session",
  owner: "fixture",
  title: "Session",
  projectID: "project",
  directory: "/project",
  timeCreated: 1,
  timeUpdated: 2,
  archived: false,
  status: "idle",
  activityAuthority: "current",
  attention: {
    permissions: 0,
    childPermissions: 0,
    questions: 0,
    childQuestions: 0,
  },
};

Deno.test("disable requires current activity and a connected owner unless forced", () => {
  const runtime = owner();
  let rows = [session];
  const deps = { sessions: () => rows };
  assertEquals(classifyInstanceIdle(owner("host", "none"), deps), {
    state: "idle",
  });
  assertEquals(classifyInstanceIdle(runtime, deps), {
    state: "unproven",
    id: "fixture",
    label: "fixture",
  });
  runtime.connectionState = "connected";
  assertEquals(classifyInstanceIdle(runtime, deps), { state: "idle" });
  rows = [{ ...session, activityAuthority: "stale", status: "busy" }];
  const failure = assertThrows(
    () => evaluateAdapterDisable([runtime], deps, false),
    OperationFailure,
  );
  assertEquals(failure.code, "adapter.unproven");
  assertEquals(JSON.parse(failure.facts!.details!), {
    unproven: [{ id: "fixture", label: "fixture" }],
  });
  evaluateAdapterDisable([runtime], deps, true);
});

Deno.test("known activity wins over unproven state and cannot be forced", () => {
  const runtime = owner();
  const uncertain = owner("uncertain");
  const busy = (deps: Parameters<typeof evaluateAdapterDisable>[1]) => {
    assertEquals(classifyInstanceIdle(runtime, deps).state, "busy");
    for (const force of [false, true]) {
      assertEquals(
        assertThrows(
          () => evaluateAdapterDisable([uncertain, runtime], deps, force),
          OperationFailure,
        ).code,
        "adapter.busy",
      );
    }
  };
  const empty = { sessions: () => [] };
  const release = runtime.trackNativeEffect("running");
  busy(empty);
  release();
  for (const status of ["starting", "stopping"] as const) {
    runtime.container = { status };
    busy(empty);
  }
  runtime.container = undefined;
  for (const status of ["busy", "retry"] as const) {
    busy({ sessions: () => [{ ...session, status }] });
  }
  for (const key of ["permissions", "questions"] as const) {
    busy({
      sessions: () => [{
        ...session,
        attention: { ...session.attention, [key]: 1 },
      }],
    });
  }
  busy({ ...empty, pendingForm: (id) => id === "fixture" });
  busy({ ...empty, pendingApproval: (id) => id === "fixture" });
  busy({ ...empty, draining: (id) => id === "fixture" });
  busy({ ...empty, retainedUnseen: (id) => id === "fixture" });
});

Deno.test("an unseen finish prevents detaching an otherwise idle instance", () => {
  const runtime = owner();
  runtime.connectionState = "connected";
  const supervision = new SessionSupervision();
  const finished = {
    ...session,
    activity: { runID: "run", terminal: 10 },
  };
  let seen = 0;
  const deps = {
    sessions: () => [finished],
    unseen: () => supervision.session(finished, seen, 10).unseen === true,
  };
  assertEquals(classifyInstanceIdle(runtime, deps).state, "busy");
  assertEquals(
    assertThrows(
      () => evaluateAdapterDisable([runtime], deps, true),
      OperationFailure,
    )
      .code,
    "adapter.busy",
  );
  seen = 10;
  assertEquals(classifyInstanceIdle(runtime, deps), { state: "idle" });
  evaluateAdapterDisable([runtime], deps, false);
});
