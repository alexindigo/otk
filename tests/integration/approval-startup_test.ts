// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";
import { createInbox, lamp, permissionVisible } from "@otk/client";
import { registration as v1Registration } from "@otk/harness-opencode-v1";
import { registration } from "@otk/harness-opencode-v2-server";
import {
  hostedFixture,
  hostedRegistration,
} from "../support/hosted-registration.ts";
import { OtkDb, permissionMigrations, PermissionStore } from "@otk/store";
import {
  ascendingID,
  entityKey,
  type OutboxStatus,
  type PermissionActivityPage,
  type PermissionRequest,
} from "@otk/protocol";
import { startApplication } from "../../application.ts";
import { InboxFeature } from "../../core/features/inbox.ts";
import { RequestAttention } from "../../core/features/request-attention.ts";
import { PERMISSION_GRACE_MS } from "../../core/index/entity-states.ts";
import { InstanceRegistry } from "../../core/instances.ts";
import { BrowserV2Native } from "../support/browser-native.ts";
import { cfg } from "../support/config.ts";
import { ManualClock } from "../support/manual-clock.ts";
import { nativeFixture } from "../support/native-fixture.ts";
import { waitFor } from "../support/opencode.ts";
import { resources, test } from "../support/resources.ts";
import { testPublication } from "../support/transcript-publication.ts";
import { WsClient } from "../support/ws-client.ts";
import { standardPermissionOptions } from "../fixtures/permission-options.ts";

test("@attention @transport startup recovers an orphaned automatic start and releases follow-up ledger delivery", async () => {
  const stack = await nativeFixture({ "*": "ask" });
  const { oc, fake } = stack;
  let client: WsClient | undefined;
  try {
    const session = await oc.createSession(
      "Recover orphaned automatic permission",
    );
    const command = "printf fix2445-recovered-output";
    fake.queue({
      tool: {
        name: "bash",
        input: { command, description: "Orphan recovery probe" },
      },
    }, { chunks: ["Orphan recovery completed"] });
    await oc.prompt(session.id, "Run the orphan recovery probe");
    const [pending] = await waitFor(
      () => oc.listPermissions(session.id),
      (rows) => rows.length === 1,
    );
    const request: PermissionRequest = {
      id: pending.id,
      sessionID: session.id,
      kind: "bash",
      title: "Orphan recovery probe",
      patterns: [command],
      alwaysPatterns: [],
      options: standardPermissionOptions,
      time: Date.now(),
      detail: { kind: "bash", command },
    };
    const historicalID = "per_historical_absent";
    const state = join(oc.root, "orphaned-auto-state");
    const db = new OtkDb(state, [permissionMigrations], { busyms: 5000 });
    try {
      const store = new PermissionStore(db);
      store.setAuto(session.id, true);
      for (const id of [pending.id, historicalID]) {
        store.start({
          session: session.id,
          requestID: id,
          request: JSON.stringify({ ...request, id }),
          reply: "once",
          source: "auto",
          owner: session.id,
        });
      }
    } finally {
      await db.close();
    }
    const server = await stack.sidecar({ state: { path: state } });
    client = new WsClient(server.url);
    await client.connect(oc.directory, session.id);
    await waitFor(() => oc.listPermissions(session.id), (rows) => !rows.length);
    const activity = await waitFor(
      () =>
        client!.rpc<PermissionActivityPage>("permission.activity", {
          sessionID: session.id,
        }),
      (page) => page.entries.some((row) => row.outcome === "confirmed"),
    );
    const recovered = activity.entries.filter((row) =>
      row.request.id === pending.id
    );
    assertEquals(recovered.map((row) => [row.source, row.outcome]), [
      ["auto", "confirmed"],
      ["auto", "failed"],
    ]);
    assertEquals(recovered[1].failure?.code, "permission.interrupted");
    assertEquals(
      activity.entries.filter((row) => row.request.id === historicalID)
        .map((row) => row.outcome),
      ["started"],
    );
    await waitFor(
      () =>
        oc.request<{
          info: { role: string };
          parts: { text?: string; state?: { output?: string } }[];
        }[]>(`/session/${session.id}/message`),
      (messages) => {
        const executed = messages.some((message) =>
          message.parts.some((part) =>
            part.state?.output === "fix2445-recovered-output"
          )
        );
        const completed = messages.some((message) =>
          message.info.role === "assistant" &&
          message.parts.some((part) =>
            part.text === "Orphan recovery completed"
          )
        );
        return executed && completed;
      },
    );
    // A normal selected view loads and accepts its first page before sending.
    // This releases the view's optional-activity acquisition barrier as well.
    await client.rpc("session.messages", { sessionID: session.id });
    const messageID = ascendingID("msg");
    fake.queue({
      forPrompt: "Status? TLDR",
      chunks: ["Recovered follow-up completed"],
    });
    await client.rpc("session.outbox.enqueue", {
      sessionID: session.id,
      messageID,
      mode: "normal",
      parts: [{ kind: "text", text: "Status? TLDR" }],
      model: { provider: "fake", model: "scripted" },
    });
    const status = await waitFor(
      () =>
        client!.rpc<OutboxStatus | null>("session.outbox.status", {
          sessionID: session.id,
          messageID,
        }),
      (value) => value?.state.phase === "started",
    );
    assertEquals(status?.state.phase, "started");
    await waitFor(
      () => oc.readMessages(session.id),
      (messages) => {
        const history = JSON.stringify(messages);
        return history.includes(messageID) &&
          history.includes("Recovered follow-up completed");
      },
    );
    assertEquals(
      server.log.includes("permission auto reply:"),
      false,
      server.log,
    );
  } finally {
    await client?.close();
    await stack.stop();
  }
});

test("@attention @transport pending startup permission is auto-approved once after native bootstrap", async () => {
  const stack = await nativeFixture({ "*": "ask" });
  const { oc, fake } = stack;
  let client: WsClient | undefined;
  try {
    const session = await oc.session<{ id: string }>("/session", {
      method: "POST",
      body: { title: "Startup automatic permission" },
    });
    fake.queue({
      tool: {
        name: "bash",
        input: {
          command: "printf fx32-startup-output",
          description: "Startup permission probe",
        },
      },
    }, { chunks: ["Startup permission completed"] });
    await oc.request(`/session/${session.id}/prompt_async`, {
      method: "POST",
      body: {
        parts: [{ type: "text", text: "Run the startup permission probe" }],
      },
    });
    const pending = await waitFor(
      () => oc.request<{ id: string }[]>("/permission"),
      (rows) => rows.length === 1,
    );
    const state = join(oc.root, "startup-auto-state");
    const db = new OtkDb(state, [permissionMigrations], { busyms: 5000 });
    try {
      new PermissionStore(db).setAuto(session.id, true);
    } finally {
      await db.close();
    }
    // OTK has never connected to this native. Its stored policy must apply to
    // the initial pending inventory, without a browser or a changed fingerprint.
    const server = await stack.sidecar({ state: { path: state } });
    client = new WsClient(server.url);
    await client.connect();
    await waitFor(
      () => oc.request<unknown[]>("/permission"),
      (rows) => rows.length === 0,
    );
    const activity = await waitFor(
      () =>
        client!.rpc<PermissionActivityPage>("permission.activity", {
          sessionID: session.id,
        }),
      (page) => page.entries.some((row) => row.outcome === "confirmed"),
    );
    assertEquals(
      activity.entries.map((row) => ({
        id: row.request.id,
        outcome: row.outcome,
        source: row.source,
      })),
      [
        { id: pending[0].id, outcome: "confirmed", source: "auto" },
      ],
    );
    const history = await waitFor(
      () =>
        oc.request<
          { parts: { tool?: string; state?: { output?: string } }[] }[]
        >(`/session/${session.id}/message`),
      (messages) =>
        messages.some((message) =>
          message.parts.some((part) =>
            part.state?.output === "fx32-startup-output"
          )
        ),
    );
    assert(history.length > 0);
    assertEquals(
      server.log.includes("permission auto reply:"),
      false,
      server.log,
    );
  } finally {
    await client?.close();
    await stack.stop();
  }
});

test("@attention @transport a permission ended while OTK was down is not surfaced after restart", async () => {
  const stack = await nativeFixture({ "*": "ask" });
  const { oc, fake } = stack;
  const session = await oc.createSession("Native permission outlives OTK");
  const state = { path: join(oc.root, "restarted-permission") };
  const before = await stack.sidecar({ state });
  const first = new WsClient(before.url);
  let after: WsClient | undefined;
  try {
    await first.connect(oc.directory, session.id);
    await first.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    first.send({ t: "subscribe", sessionID: session.id });
    fake.queue({
      tool: {
        name: "bash",
        input: {
          command: "printf native-approval",
          description: "Native approval while OTK is down",
        },
      },
    }, { chunks: ["Continued on native authority."] });
    await oc.prompt(session.id, "Request permission before restart.");
    const pending = await waitFor(
      () => oc.listPermissions(session.id),
      (rows) => rows.length === 1,
    );
    await first.wait((frame) =>
      frame.t === "content" && frame.event.op === "permission.upsert"
    );
    await first.close();
    await before.stop();
    await oc.replyPermission(session.id, pending[0].id, "once");
    await waitFor(
      () => oc.listPermissions(session.id),
      (rows) => rows.length === 0,
    );

    const restarted = await stack.sidecar({ state });
    after = new WsClient(restarted.url);
    await after.connect(oc.directory, session.id);
    after.send({ t: "subscribe", sessionID: session.id });
    await after.wait((frame) =>
      frame.t === "harness" && frame.state === "connected"
    );
    assertEquals(
      await after.rpc("permission.list", { sessionID: session.id }),
      [],
    );
    await after.rpc("session.messages", { sessionID: session.id });
    assertEquals(
      after.frames.some((frame) =>
        frame.t === "content" && frame.event.op === "permission.upsert" &&
        frame.event.request.id === pending[0].id
      ),
      false,
    );
  } finally {
    await after?.close();
    await first.close();
    await stack.stop();
  }
});

for (const outcome of [false, true, "rejected", "ack-pending"] as const) {
  const staysPending = outcome === true;
  const scenario = typeof outcome === "boolean"
    ? `pending through grace=${outcome}`
    : outcome;
  test(`@attention @transport inherited startup approval waits for readiness: ${scenario}`, async () => {
    const stack = await nativeFixture({ "*": "ask" });
    const { oc, fake } = stack;
    const root = await oc.createSession("Startup approval policy owner");
    const helper = await oc.session<{ id: string }>("/session", {
      method: "POST",
      body: { title: "Startup approval helper", parentID: root.nativeID },
    });
    const state = { path: join(oc.root, "held-auto-state") };
    const db = new OtkDb(state.path, [permissionMigrations], { busyms: 5000 });
    try {
      new PermissionStore(db).setAuto(root.id, true);
    } finally {
      await db.close();
    }
    const prior = await stack.sidecar({ state });
    const priorClient = new WsClient(prior.url);
    try {
      await priorClient.connect();
      await priorClient.wait((frame) =>
        frame.t === "harness" && frame.state === "connected"
      );
    } finally {
      await priorClient.close();
      await prior.stop();
    }
    fake.queue({
      tool: {
        name: "bash",
        input: {
          command: "printf inherited-startup-output",
          description: "Inherited startup approval probe",
        },
      },
    }, { chunks: ["Inherited startup approval completed"] });
    await oc.prompt(helper.id, "Run the inherited startup permission probe");
    const [pending] = await waitFor(
      () => oc.listPermissions(helper.id),
      (rows) => rows.length === 1,
    );

    const settings = cfg();
    settings.auth.type = "none";
    settings.server.port = 0;
    settings.harness.db = oc.db;
    settings.harness.url = oc.url;
    settings.state.path = state.path;

    const releaseReply = Promise.withResolvers<void>();
    const releaseInventory = Promise.withResolvers<void>();
    const attempts: unknown[] = [], responses: number[] = [];
    const freshInventories: { id: string; sessionID: string }[][] = [];
    let freshReadStarted = false;
    const v2 = oc.kind === "opencode-v2-server";
    const fetcher: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (
        outcome === "ack-pending" && responses.length &&
        request.method === "GET" &&
        path === (v2 ? "/api/permission/request" : "/permission")
      ) {
        freshReadStarted = true;
        await releaseInventory.promise;
        // Pass through to native: the pre-reply cache cannot supply this result.
        const response = await fetch(request);
        if (response.ok) {
          const body = await response.clone().json();
          freshInventories.push(v2 ? body.data : body);
        }
        return response;
      }
      if (
        request.method !== "POST" ||
        !path.endsWith(`/permission/${pending.id}/reply`)
      ) return await fetch(request);
      attempts.push(await request.clone().json());
      await releaseReply.promise;
      // Only the original controls send a real reply, to their own fake-LLM ask.
      const response = outcome === "rejected"
        ? Response.json({ message: "Fixture refused permission reply" }, {
          status: 409,
        })
        : outcome === "ack-pending"
        ? v2 ? new Response(null, { status: 204 }) : Response.json(true)
        : await fetch(request);
      responses.push(response.status);
      return response;
    };
    const publication = testPublication(settings.messages);
    const adapter = oc instanceof BrowserV2Native
      ? hostedFixture(
        registration,
        {
          serviceFile: oc.native.serviceFile,
          harness: settings.harness,
          messages: settings.messages,
        },
        {},
        publication,
        undefined,
        undefined,
        fetcher,
      )
      : hostedRegistration(
        v1Registration(settings, fetcher),
        settings.messages,
        publication,
      );
    const start = adapter.core.start.bind(adapter.core);
    let begin!: () => Promise<void>;
    let ready: (() => void) | undefined;
    // Install the existing test clock before bootstrap can publish any asks.
    // Only the app's readiness callback is gated after real native inventory.
    adapter.core.start = (sink) => {
      begin = () =>
        start({
          ...sink,
          connection(state) {
            if (state === "connected") ready = () => sink.connection(state);
            else sink.connection(state);
          },
        });
      return Promise.resolve();
    };
    const app = await startApplication(
      settings,
      InstanceRegistry.standalone(adapter),
      fromFileUrl(new URL("../../web/dist/", import.meta.url)),
    );
    resources().defer("held approval application", async () => {
      releaseReply.resolve();
      releaseInventory.resolve();
      await app.stop();
    });
    const inbox = app.connections.sources.find((s) =>
      s instanceof InboxFeature
    );
    assert(inbox);
    const clock = new ManualClock();
    assert(Reflect.set(inbox.states, "clock", clock));
    await begin();
    await waitFor(() => ready, Boolean);
    const observed = app.index.getMetadata(helper.id);
    assertEquals(observed?.parentID, root.id);
    assertEquals(observed?.activity?.permissions, {
      keys: [pending.id],
      fresh: true,
    });

    const url = `http://127.0.0.1:${app.server.addr.port}`;
    const client = new WsClient(url), foreign = new WsClient(url);
    const consumer = createInbox({ call: (m, p) => client.rpc(m, p) });
    let cursor = 0;
    const consume = () => {
      for (const frame of client.frames.slice(cursor)) consumer.receive(frame);
      cursor = client.frames.length;
      return consumer.entities.get(entityKey("session", helper.id));
    };
    await client.connect(oc.directory, helper.id);
    await foreign.connect(join(oc.root, "foreign"));
    const foreignRoute = () =>
      foreign.frames.some((frame) =>
        frame.t === "index.snapshot"
          ? frame.entries.some((row) => row.id === helper.id)
          : frame.t === "index.patch" &&
            frame.ops.some((op) =>
              op.op === "upsert" && op.entry.id === helper.id
            )
      );
    await foreign.wait((frame) => frame.t === "view.ready");
    const requestID =
      app.index.requestID?.(helper.id, "permission", pending.id) ??
        pending.id;
    const paint = () => {
      consume();
      return {
        dock: permissionVisible(consumer.entities, helper.id, requestID),
        lamp: lamp(consumer.entities, entityKey("session", helper.id)),
      };
    };
    await waitFor(consume, Boolean);
    const assertHidden = () => {
      const value = paint();
      assertEquals(value.dock, false, "The composer must not take over early");
      assert(
        value.lamp !== "blocked",
        "The helper lamp must not turn red early",
      );
    };
    // A new view baseline is a delivery fence after the clock advance.
    clock.advanceTo(3 * PERMISSION_GRACE_MS);
    const baseline = client.frames.length;
    client.lease({
      directory: oc.directory,
      selected: helper.id,
      crumbs: [],
      rows: [],
    });
    await waitFor(
      () => client.frames.slice(baseline),
      (frames) => frames.some((frame) => frame.t === "inbox.snapshot"),
    );
    assertHidden();
    assert(!foreignRoute(), "A foreign view must not acquire the ask early");
    assertEquals(attempts, []);
    assertEquals(await oc.listPermissions(helper.id), [pending]);

    ready!();
    await waitFor(() => attempts.length, (count) => count === 1);
    assertHidden();
    const fenceViews = async () => {
      const selectedBaseline = client.frames.length;
      const foreignBaseline = foreign.frames.length;
      client.lease({
        directory: oc.directory,
        selected: helper.id,
        crumbs: [],
        rows: [],
      });
      foreign.lease({
        directory: join(oc.root, "foreign"),
        crumbs: [],
        rows: [],
      });
      await Promise.all([
        waitFor(
          () => client.frames.slice(selectedBaseline),
          (frames) => frames.some((frame) => frame.t === "inbox.snapshot"),
        ),
        waitFor(
          () => foreign.frames.slice(foreignBaseline),
          (frames) => frames.some((frame) => frame.t === "view.ready"),
        ),
      ]);
    };
    if (staysPending) {
      clock.advanceTo(4 * PERMISSION_GRACE_MS - 1);
      assertHidden();
      assert(!foreignRoute());
      clock.advanceTo(4 * PERMISSION_GRACE_MS);
      await fenceViews();
      assertHidden();
      assert(!foreignRoute(), "An in-flight auto reply must not route abroad");
      assertEquals(responses, [], "The native reply is still held");
    }
    releaseReply.resolve();
    if (outcome === "rejected" || outcome === "ack-pending") {
      const attention = app.connections.sources.find((source) =>
        source instanceof RequestAttention
      );
      assert(attention);
      const kinds = () => attention.attentionOf(helper.id);
      if (outcome === "ack-pending") {
        await waitFor(() => freshReadStarted, Boolean);
        clock.advanceTo(4 * PERMISSION_GRACE_MS);
        await fenceViews();
        assertHidden();
        assert(!foreignRoute(), "The pre-ack cache must not route the ask");
        assert(!kinds().includes("permission"));
        assertEquals(freshInventories, []);
        releaseInventory.resolve();
        await waitFor(
          () => freshInventories,
          (reads) =>
            reads.some((rows) =>
              rows.some((row) =>
                row.id === pending.id && row.sessionID === helper.nativeID
              )
            ),
        );
      } else {
        const activity = await waitFor(
          () =>
            client.rpc<PermissionActivityPage>("permission.activity", {
              sessionID: helper.id,
            }),
          (page) => page.entries.some((row) => row.outcome === "failed"),
        );
        assertEquals(
          activity.entries.map((row) => [
            row.request.id,
            row.source,
            row.outcome,
          ]),
          [[pending.id, "auto", "failed"]],
        );
      }
      assertEquals(await oc.listPermissions(helper.id), [pending]);
      await waitFor(kinds, (value) => value.includes("permission"));
      await fenceViews();
      assertHidden();
      clock.advanceTo(clock.now() + PERMISSION_GRACE_MS);
      assertEquals(await waitFor(paint, (value) => value.dock), {
        dock: true,
        lamp: "blocked",
      });
      await waitFor(foreignRoute, Boolean);
      assertEquals(attempts, [v2 ? { decision: "once" } : { reply: "once" }]);
      assertEquals(responses, [outcome === "rejected" ? 409 : v2 ? 204 : 200]);
      return;
    }
    await waitFor(() => oc.listPermissions(helper.id), (rows) => !rows.length);
    const activity = await waitFor(
      () =>
        client.rpc<PermissionActivityPage>("permission.activity", {
          sessionID: helper.id,
        }),
      (page) => page.entries.some((row) => row.outcome === "confirmed"),
    );
    assertEquals(
      activity.entries.map((row) => ({
        source: row.source,
        owner: row.owner,
        reply: row.reply,
        outcome: row.outcome,
      })),
      [{ source: "auto", owner: root.id, reply: "once", outcome: "confirmed" }],
    );
    await waitFor(paint, (value) => !value.dock && value.lamp !== "blocked");
    if (!staysPending) {
      // Settlement projection must be observed before crossing the old deadline.
      await waitFor(
        () => app.index.getMetadata(helper.id)?.activity?.permissions,
        (inventory) => !inventory?.keys.includes(pending.id),
      );
      clock.advanceTo(4 * PERMISSION_GRACE_MS);
      assertHidden();
      assert(!foreignRoute());
    }
    assertEquals(
      attempts,
      [
        oc.kind === "opencode-v2-server"
          ? { decision: "once" }
          : { reply: "once" },
      ],
    );
    assertEquals(responses.map((status) => status >= 200 && status < 300), [
      true,
    ]);
    await waitFor(
      () => oc.readMessages(helper.id),
      (messages) =>
        JSON.stringify(messages).includes(
          "Inherited startup approval completed",
        ),
    );
  });
}
