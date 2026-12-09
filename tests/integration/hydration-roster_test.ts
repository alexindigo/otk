// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import type { HydrationCheckResult, ServerFrame } from "@otk/protocol";
import {
  OtkDb,
  programsMigrations,
  ProgramStore,
  ProjectOrderStore,
  Projects,
  projectsMigrations,
} from "@otk/store";
import { nativeVersion } from "../support/native.ts";
import { selectedNative } from "../support/native-testing.ts";
import { waitFor } from "../support/opencode.ts";
import { test } from "../support/resources.ts";
import { SidecarTest } from "../support/sidecar.ts";
import { WsClient } from "../support/ws-client.ts";

class RosterPeer extends WsClient {
  override send(value: unknown): void {
    super.send(
      value && typeof value === "object" && "t" in value && value.t === "hello"
        ? { ...value, hydration: 1 }
        : value,
    );
  }
}

const scope = { kind: "programsAndProjects" } as const;
const owner = (frame: ServerFrame) =>
  frame.t === "projects.order" || frame.t === "programs";

test(`native ${nativeVersion}: scoped roster then live authority on cold and warm attachments`, async () => {
  const oc = await selectedNative();
  let projectID = "", programID = "";
  const server = await SidecarTest.start(oc, {}, {
    beforeStart(statePath) {
      const db = new OtkDb(
        statePath,
        [projectsMigrations, programsMigrations],
        {
          busyms: 5000,
        },
      );
      try {
        new Projects(db).add("local", oc.directory);
        const order = new ProjectOrderStore(db);
        projectID = order.alias("local", oc.directory) ??
          order.create("local", oc.directory);
        const programs = new ProgramStore(db);
        programID = programs.create("local", "Committed program");
        programs.assign("local", projectID, programID);
      } finally {
        db.close();
      }
    },
  });
  async function check(peer: WsClient, validator?: string) {
    const { results } = await peer.rpc<HydrationCheckResult>(
      "hydration.check",
      {
        scopes: [{ scope, validator }],
      },
    );
    assertEquals(results.length, 1);
    return results[0];
  }
  const legacy = new WsClient(server.url);
  await legacy.connect();
  await legacy.wait((frame) => frame.t === "view.ready");
  const legacyAuthority = legacy.frames.filter(owner);
  assertEquals(legacyAuthority.slice(0, 2).map(({ t }) => t), [
    "projects.order",
    "programs",
  ]);
  await legacy.wait((frame) =>
    frame.t === "harness" && frame.state === "connected"
  );
  // Let production inventory and projection settle without consuming the first
  // roster answer of either scoped connection.
  const prepared = await waitFor(
    () => check(legacy),
    (reply) => reply.kind === "changed",
  );
  assert(prepared.kind === "changed");

  async function attach() {
    const peer = new RosterPeer(server.url);
    await peer.connect();
    const welcome = await peer.wait((frame) => frame.t === "welcome");
    assert(welcome.t === "welcome" && welcome.hydration === 1);
    await peer.wait((frame) => frame.t === "hydration.attention");
    await peer.wait((frame) => frame.t === "view.ready");
    assertEquals(peer.frames.filter(owner), []);
    return peer;
  }
  async function pair(peer: WsClient, after: number) {
    const reply = await peer.wait((frame) => frame.t === "request.result");
    assert(reply.t === "request.result" && reply.outcome.ok);
    const index = peer.frames.indexOf(reply);
    assert(index >= after);
    await waitFor(() => peer.frames.length, (length) => length >= index + 3);
    const [order, programs] = peer.frames.slice(index + 1, index + 3);
    assert(order.t === "projects.order" && programs.t === "programs");
    assertEquals(order.projects[0], {
      id: projectID,
      directories: [oc.directory],
    });
    assertEquals(programs.members[projectID].program, programID);
    return index + 1;
  }

  const cold = await attach();
  const coldStart = cold.frames.length;
  const changed = await check(cold);
  assert(changed.kind === "changed");
  await pair(cold, coldStart);
  const project = changed.page.rows.find((row) => row.id === oc.directory);
  assert(project?.kind === "project");
  assertEquals(project.value.displaySlot, {
    id: projectID,
    rank: 0,
    ordinal: 0,
  });
  assertEquals(project.value.membership?.program, programID);
  await cold.close();

  const warm = await attach();
  const warmStart = warm.frames.length;
  const unchanged = { kind: "unchanged", scope } as const;
  assertEquals(await check(warm, changed.page.validator), unchanged);
  const releasedAt = await pair(warm, warmStart);
  assertEquals((await check(warm, changed.page.validator)).scope, scope);
  // The next view acknowledgement fences any extra frames from that result.
  warm.lease({ crumbs: [], rows: [] });
  await warm.wait((frame) => frame.t === "view.ready" && frame.epoch === 1);
  // Native discovery may still add a project and advance a live revision.
  // That is not a second release of an already emitted owner's revision.
  const revisions = warm.frames.slice(releasedAt).filter(owner)
    .map(({ t, revision }) => `${t}:${revision}`);
  assertEquals(revisions, [...new Set(revisions)]);
  assert(!warm.frames.some((frame) => frame.t === "inbox.snapshot"));
});
