// SPDX-License-Identifier: LGPL-3.0-only
import { fixturePage } from "../../support/message-pages.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import { type Capabilities, type Harness, HarnessError } from "@otk/harness";
import { FailureCause, type PermissionReply } from "@otk/protocol";
import { OtkDb, Prefs, prefsMigrations } from "@otk/store";
import {
  InstanceRegistry,
  prefsOptions,
  registerPermissions,
  registerSessions,
  RpcRegistry,
  startCore,
} from "../../../core/mod.ts";
import { test } from "../../support/resources.ts";
import { WsClient } from "../../support/ws-client.ts";
import { cfg, fixture } from "./support.ts";
import {
  notificationFailure,
  operationFailure,
  operationFailureNote,
  RequestFailure,
} from "@otk/client";
import { requestsMigrations, sessionOwnersMigrations } from "@otk/store";
import { diagnosticsLog } from "../../../core/diagnostics-log.ts";

function backend(get: (id: string) => never = () => {
  throw new Error("unused");
}, capabilities: Capabilities = {}): Harness {
  return {
    core: {
      kind: "error-boundary",
      version: "1",
      start: (sink) => {
        sink.connection?.("connected");
        return Promise.resolve();
      },
      stop: async () => {},
      subscriptions() {},
      getSession: get,
      identities: (ids) => {
        ids.forEach(get);
        return Promise.resolve([]);
      },
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: () => Promise.reject(new Error("unused")),
    },
    capabilities,
  };
}

test("permission reply validates original literals before capability or journal admission", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 }),
    received: PermissionReply[] = [];
  const harness = backend(undefined, {
    permissions: {
      listPermissions: () => Promise.resolve([]),
      replyPermission: (input) => {
        received.push(input);
        return Promise.resolve();
      },
    },
  });
  try {
    for (const journal of [false, true]) {
      const rpc = new RpcRegistry(harness, db);
      registerPermissions(
        rpc,
        harness,
        journal
          ? (input) => {
            received.push(input);
            return Promise.resolve();
          }
          : undefined,
      );
      for (
        const optionId of [
          ["once"],
          ["always"],
          ["reject"],
          { toString: () => "once" },
          null,
          0,
          true,
        ]
      ) {
        await assertRejects(
          () =>
            rpc.dispatch("permission.reply", {
              sessionID: "tstv1-s",
              requestID: "r",
              optionId,
            }),
          HarnessError,
          "Invalid permission reply",
        );
      }
      assertEquals(received, []);
      for (const optionId of ["once", "always", "reject"]) {
        await rpc.dispatch("permission.reply", {
          sessionID: "tstv1-s",
          requestID: "r",
          optionId,
        });
      }
      assertEquals(
        received.map((value) => value.optionId),
        ["once", "always", "reject"],
      );
      received.length = 0;
    }
  } finally {
    await db.close();
  }
});

test("unknown backend failures always reach the real WS caller with nonempty text and typed codes", async () => {
  const failures = [
    null,
    undefined,
    "native unavailable",
    {
      message: "plain failure",
    },
    new HarnessError("owned", "typed failure"),
    new FailureCause(
      "provider connection failed internally",
      { reason: "The provider rejected this read" },
    ),
  ];
  const expected = [
    "Unknown error",
    "Unknown error",
    "native unavailable",
    "plain failure",
    "typed failure",
    "provider connection failed internally",
  ];
  const root = await fixture(), settings = cfg();
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.state.path = join(root, "state");
  const harness = backend((id) => {
    throw failures[Number(id.slice("tstv1-".length))];
  });
  const db = new OtkDb(settings.state.path, [
      prefsMigrations,
      requestsMigrations,
      sessionOwnersMigrations,
    ], { busyms: 5000 }),
    rpc = new RpcRegistry(harness, db);
  registerSessions(rpc, harness);
  const lines: string[] = [];
  const app = await startCore({
    cfg: settings,
    instances: InstanceRegistry.standalone(harness),
    store: db,
    prefs: new Prefs(db, prefsOptions),
    rpc,
    staticRoot: root,
    diagnostic: diagnosticsLog("warn", (_, line) => lines.push(line)),
  });
  const ws = new WsClient(`http://127.0.0.1:${app.server.addr.port}`);
  try {
    await ws.connect();
    for (const [index, message] of expected.entries()) {
      const failure = await assertRejects(
        () => ws.rpc("session.get", { sessionID: `tstv1-${index}` }),
        RequestFailure,
      );
      assertEquals(
        failure.message,
        index === 4
          ? "typed failure"
          : index === 5
          ? "The provider rejected this read"
          : "Request rejected",
      );
      assertEquals(
        failure.failure.code,
        index === 4 ? "owned" : "action.rejected",
      );
      assertEquals(
        JSON.stringify(failure.failure).includes(message),
        index === 4,
      );
      assertEquals(
        lines.filter((line) => line.includes(failure.failure.diagnosticID)),
        [`operation session.get ${failure.failure.diagnosticID}: ${message}`],
      );
      const note = operationFailureNote(operationFailure(failure))!;
      const details = notificationFailure(note)?.details;
      assertEquals(
        details,
        index === 4
          ? "typed failure"
          : index === 5
          ? "The provider rejected this read"
          : "The server could not complete the operation (action.rejected).",
      );
    }
  } finally {
    await ws.close();
    await app.stop();
  }
});
