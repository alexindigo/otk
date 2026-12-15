// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type {
  ContainerDrainSummary,
  ExecutionProfile,
  ProgramsFrame,
} from "@otk/protocol";
import {
  canResumeDrain,
  canUpgradeAndDrain,
  drainBlockedHint,
  drainCancelInstance,
  drainCountsText,
  drainRowText,
  drainTargetInstance,
  hasDrainDetails,
  hasLiveDrain,
  isDrainMissingModels,
} from "../container-drain.ts";
import { executionIndicator } from "../execution-owner.ts";
import { createIndex } from "../index.ts";
import { createPrograms } from "../programs.ts";
import { createServerResources } from "../server-resources.ts";
import type { ClientSidecars, SidecarState } from "../sidecars.ts";

function makeProfile(
  overrides: Partial<ExecutionProfile> = {},
): ExecutionProfile {
  return {
    key: "p-gen1",
    instance: "p-gen1",
    label: "Workspace",
    template: "path-fixture",
    templateLabel: "Path fixture",
    scope: { kind: "program", id: "prog-1" },
    scopes: [{ kind: "program", id: "prog-1" }],
    status: "running",
    generation: 1,
    sessions: 3,
    controls: true,
    ...overrides,
  };
}

function makeDrain(
  overrides: Partial<ContainerDrainSummary> = {},
): ContainerDrainSummary {
  return {
    id: "drain-1",
    role: "source",
    peerInstance: "p-gen2",
    state: "active",
    moved: 2,
    busy: 1,
    blocked: 1,
    remaining: 2,
    missingModels: ["openai/gpt-6.1-sol (high)"],
    blockedReason: "Missing on new container: openai/gpt-6.1-sol (high)",
    ...overrides,
  };
}

Deno.test("container drain helpers classify live drains, missing models, and upgrade/resume gates", () => {
  assertEquals(hasLiveDrain(undefined), false);
  assertEquals(hasLiveDrain(makeDrain({ state: "starting" })), true);
  assertEquals(hasLiveDrain(makeDrain({ state: "active" })), true);
  assertEquals(hasLiveDrain(makeDrain({ state: "completed" })), false);
  assertEquals(hasLiveDrain(makeDrain({ state: "cancelled" })), false);
  assertEquals(hasLiveDrain(makeDrain({ state: "failed" })), false);

  assertEquals(isDrainMissingModels(makeDrain()), true);
  assertEquals(
    isDrainMissingModels(makeDrain({ blocked: 0 })),
    false,
  );
  assertEquals(
    isDrainMissingModels(makeDrain({ missingModels: [] })),
    false,
  );
  assertEquals(
    isDrainMissingModels(makeDrain({ state: "cancelled" })),
    false,
  );

  const changed = makeProfile({ templateChanged: ["+ mount ~/Builds"] });
  assertEquals(canUpgradeAndDrain(changed, true), true);
  assertEquals(canUpgradeAndDrain(changed, false), false);
  assertEquals(
    canUpgradeAndDrain({ ...changed, staged: true }, true),
    false,
  );
  assertEquals(
    canUpgradeAndDrain({ ...changed, status: "stopped" }, true),
    false,
  );
  assertEquals(
    canUpgradeAndDrain({ ...changed, drain: makeDrain() }, true),
    false,
  );

  const retained = makeProfile({
    scopes: [],
    sessions: 2,
    drain: makeDrain({ state: "cancelled" }),
  });
  assertEquals(canResumeDrain(retained, true), true);
  assertEquals(canResumeDrain(retained, false), false);
  assertEquals(canResumeDrain({ ...retained, sessions: 0 }, true), false);
  assertEquals(canResumeDrain({ ...retained, staged: true }, true), false);
  assertEquals(
    canResumeDrain(
      { ...retained, drain: makeDrain({ state: "active" }) },
      true,
    ),
    false,
  );
});

Deno.test("container drain helpers resolve cancel/target instances and user-facing summaries", () => {
  const sourceDrain = makeDrain({ role: "source", peerInstance: "p-gen2" });
  const targetDrain = makeDrain({ role: "target", peerInstance: "p-gen1" });

  assertEquals(drainCancelInstance("p-gen1", sourceDrain), "p-gen1");
  assertEquals(drainCancelInstance("p-gen2", targetDrain), "p-gen1");
  assertEquals(drainTargetInstance("p-gen1", sourceDrain), "p-gen2");
  assertEquals(drainTargetInstance("p-gen2", targetDrain), "p-gen2");

  assertEquals(drainCountsText(sourceDrain), "2 moved, 1 busy, 1 held back");
  assertEquals(
    drainRowText(sourceDrain),
    "Draining: 2 moved, 1 busy, 1 held back",
  );
  assertEquals(
    drainRowText(targetDrain),
    "Receiving drained sessions (2 moved)",
  );
  assertEquals(
    drainRowText(makeDrain({ state: "starting" })),
    "Starting upgrade...",
  );
  assertEquals(
    drainRowText(makeDrain({ state: "failed", error: "Image pull timed out" })),
    "Upgrade failed: Image pull timed out",
  );

  assertEquals(
    drainBlockedHint(sourceDrain),
    "Held back: waiting on new container for openai/gpt-6.1-sol (high)",
  );
  assertEquals(
    drainBlockedHint(targetDrain),
    "Missing: openai/gpt-6.1-sol (high) -- sign in here",
  );
  assertEquals(
    drainBlockedHint(
      makeDrain({
        missingModels: undefined,
        blockedReason: "Open terminal in container",
      }),
    ),
    "Open terminal in container",
  );
  assertEquals(hasDrainDetails(sourceDrain), true);
  assertEquals(
    hasDrainDetails(makeDrain({ state: "completed", blocked: 0 })),
    false,
  );
  assertEquals(
    hasDrainDetails(
      makeDrain({ state: "failed", blocked: 0, error: "Container exited" }),
    ),
    true,
  );
});

Deno.test("executionIndicator projects drain summary, instance, and generation onto OwnerIndicator data", () => {
  const programs = createPrograms();
  const drain = makeDrain();
  const frame: ProgramsFrame = {
    t: "programs",
    revision: 1,
    auto: true,
    programs: [{
      id: "prog-1",
      name: "Workspace",
      named: true,
      origin: "user",
    }],
    members: {},
    execution: [{
      scope: { kind: "project", id: "proj-1" },
      setting: { mode: "inherit" },
      desired: {
        mode: "container",
        scope: { kind: "program", id: "prog-1" },
        template: "path-fixture",
      },
      targetKind: "container-default",
      targetOwner: {
        kind: "container-default",
        source: "From program Workspace",
      },
      targetProfile: "p-gen1",
    }],
    profiles: [makeProfile({ drain })],
  };
  programs.receive(frame);
  const server: SidecarState = {
    id: "local",
    label: "Local",
    baseUrl: "",
    status: "connected",
    harness: "connected",
    capabilities: [],
    roster: {
      default: "host",
      instances: [
        {
          id: "host",
          kind: "host",
          version: "2.2.6",
          label: "This machine",
          status: "connected",
          capabilities: [],
        },
        {
          id: "p-gen1",
          kind: "container",
          version: "2.2.6",
          label: "Workspace: Path fixture",
          status: "connected",
          capabilities: [],
          container: { status: "running" },
        },
      ],
    },
  };

  const fromSession = executionIndicator(server, programs, {
    owner: "p-gen1",
    ownerKind: "container-default",
    ownerSource: "From program Workspace",
  });
  assertEquals(fromSession?.instance, "p-gen1");
  assertEquals(fromSession?.generation, 1);
  assertEquals(fromSession?.drain, drain);
  assertEquals(fromSession?.status, "running");

  const fromProject = executionIndicator(server, programs, undefined, "proj-1");
  assertEquals(fromProject?.instance, "p-gen1");
  assertEquals(fromProject?.generation, 1);
  assertEquals(fromProject?.drain, drain);
});

Deno.test("ServerResources calls programs.container.{upgrade,drain,cancelDrain} RPCs", async () => {
  const calls: { method: string; params: unknown }[] = [];
  const fakeConnection = {
    rpc: {
      call(method: string, params: unknown) {
        calls.push({ method, params });
        if (method === "programs.container.upgrade") {
          return Promise.resolve({ drainID: "d-1", targetInstance: "p-gen2" });
        }
        if (method === "programs.container.drain") {
          return Promise.resolve({ drainID: "d-2", targetInstance: "p-gen2" });
        }
        return Promise.resolve(true);
      },
      intent: () => "intent-1",
      ownsFailure: () => false,
    },
    attention: { subscribe: () => () => {}, forms: () => [] },
    requests: { clientID: "c-1" },
    base: new URL("http://localhost/"),
    viewEpoch: 1,
    view() {},
    send() {},
  };
  const resources = createServerResources({
    index: createIndex(),
    sidecars: () =>
      ({
        state: { list: [] },
        connection: () => fakeConnection,
        subscribe: () => () => {},
        stop() {},
      }) as unknown as ClientSidecars,
  });

  assertEquals(
    await resources.upgradeExecutionContainer("local", "p-gen1"),
    { drainID: "d-1", targetInstance: "p-gen2" },
  );
  assertEquals(
    await resources.drainExecutionContainer("local", "p-gen1"),
    { drainID: "d-2", targetInstance: "p-gen2" },
  );
  assertEquals(
    await resources.drainExecutionContainer("local", "p-gen1", "p-gen3"),
    { drainID: "d-2", targetInstance: "p-gen2" },
  );
  await resources.cancelExecutionDrain("local", "p-gen1");

  assertEquals(calls, [
    { method: "programs.container.upgrade", params: { instance: "p-gen1" } },
    { method: "programs.container.drain", params: { instance: "p-gen1" } },
    {
      method: "programs.container.drain",
      params: { instance: "p-gen1", target: "p-gen3" },
    },
    {
      method: "programs.container.cancelDrain",
      params: { instance: "p-gen1" },
    },
  ]);
  resources.stop();
});
