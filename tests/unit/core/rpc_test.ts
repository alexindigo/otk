// SPDX-License-Identifier: LGPL-3.0-only
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { type Capabilities, type Harness, HarnessError } from "@otk/harness";
import { createCurrentClient, Rpc, SidecarConnection } from "@otk/client";
import type { CurrentClient, Selection } from "@otk/client";
import { text } from "../../../core/ws/params.ts";
import {
  Frecency,
  frecencyMigrations,
  OtkDb,
  Prefs,
  prefsMigrations,
} from "@otk/store";
import {
  frecencyOptions,
  prefsOptions,
  registerAgents,
  registerCommands,
  registerFiles,
  registerFrecency,
  registerHistory,
  registerModels,
  registerPermissions,
  registerPrefs,
  registerPrompt,
  registerQuestions,
  registerResources,
  registerRevert,
  registerSessionQueue,
  registerSessions,
  registerShell,
  registerUsage,
  RpcRegistry,
} from "../../../core/mod.ts";
import { fixture } from "./support.ts";
import { connectRequests, replyRequest } from "../../support/request-wire.ts";

declare module "@otk/protocol" {
  interface RpcMethods {
    "external.directory": { params: Record<string, never>; result: string };
    "external.failure": { params: Record<string, never>; result: never };
    "extension.measure": {
      params: { sessionID: string; suffix: string };
      result: { directory: string; label: string };
    };
  }
}

const optional = [
  registerPrompt,
  registerShell,
  registerCommands,
  registerHistory,
  registerFiles,
  registerAgents,
  registerModels,
  registerResources,
  registerPermissions,
  registerQuestions,
  registerRevert,
  registerSessionQueue,
  registerUsage,
];

// Compile-only checks: features extend the public interface beside their code.
// Invalid calls are never invoked; runtime validation remains feature-owned.
export function typeContract(
  rpc: Rpc,
  current: CurrentClient,
  registry: RpcRegistry,
): void {
  const result: Promise<{ directory: string; label: string }> = rpc.call(
    "extension.measure",
    { sessionID: "tstv1-s", suffix: "!" },
  );
  const selected: typeof result = current.call("extension.measure", {
    suffix: "!",
  });
  void selected;
  // @ts-expect-error Missing feature-owned parameter.
  rpc.call("extension.measure", { sessionID: "tstv1-s" });
  // @ts-expect-error Incorrect feature-owned parameter type.
  current.call("extension.measure", { suffix: 1 });
  // @ts-expect-error Unknown method names are not a string escape hatch.
  rpc.call("extension.unknown", {});
  // @ts-expect-error Callers cannot supply an unrelated result type.
  rpc.call<number>("extension.measure", { sessionID: "tstv1-s", suffix: "!" });
  // @ts-expect-error The result belongs to the method, not the caller.
  const wrong: Promise<number> = result;
  void wrong;
  registry.register("extension.measure", {
    params: () => undefined,
    // @ts-expect-error Server handlers must return the feature's declared result.
    handler: () => 1,
  });
  // @ts-expect-error Server registrations also reject undeclared names.
  registry.register("extension.unknown", {
    params: () => null,
    handler: () => null,
  });
}

test("feature-owned RPC augmentation reaches direct and invocation-time selected clients", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  const registry = new RpcRegistry(stub(), db);
  registry.register("extension.measure", {
    params: (p) => ({ id: text(p, "sessionID")!, suffix: text(p, "suffix")! }),
    handler: async (ctx, p) => ({
      directory: await ctx.sessionDirectory(p.id),
      label: p.id + p.suffix,
    }),
  });
  const connection = new SidecarConnection("http://127.0.0.1:1502", {
    status() {},
    frame() {},
  });
  connection.send = (frame) => {
    if (frame.t !== "request") return;
    void registry.dispatch(frame.method, frame.params).then((result) => {
      replyRequest(connection.rpc, frame, JSON.parse(JSON.stringify(result)));
    });
  };
  connectRequests(connection.rpc);
  let selection: Selection = { sidecarId: "owned", sessionID: "first" };
  const current = createCurrentClient(() => selection, () => connection);
  try {
    assertEquals(
      await connection.rpc.call("extension.measure", {
        sessionID: "direct",
        suffix: "!",
      }),
      {
        directory: "/authoritative",
        label: "direct!",
      },
    );
    assertEquals(await current.call("extension.measure", { suffix: "!" }), {
      directory: "/authoritative",
      label: "first!",
    });
    selection = { sidecarId: "owned", sessionID: "second" };
    assertEquals(await current.call("extension.measure", { suffix: "?" }), {
      directory: "/authoritative",
      label: "second?",
    });
  } finally {
    connection.rpc.close();
    await db.close();
  }
});
export function stub(
  capabilities: Capabilities = {},
  calls: unknown[] = [],
): Harness {
  const session = {
    id: "tstv1-session",
    directory: "/authoritative",
    title: "Title",
    projectID: "project",
    time: { created: 1, updated: 2 },
    archived: false,
  };
  return {
    core: {
      kind: "stub",
      version: "1",
      start: async () => {},
      stop: async () => {},
      subscriptions() {},
      identities: (ids) => {
        calls.push(["identities", ids]);
        return Promise.resolve(
          ids.map((id) => ({ id, directory: session.directory })),
        );
      },
      getSession: (id) => {
        calls.push(["get", id]);
        return Promise.resolve({ ...session, id });
      },
      listChildren: (id) => {
        calls.push(["children", id]);
        return Promise.resolve([]);
      },
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id, opts) => {
        calls.push(["messages", id, {
          before: opts.before,
          publish: typeof opts.publish,
        }]);
        return Promise.resolve(
          fixturePage(id, [], undefined, { ...session, id }),
        );
      },
      createSession: (input) => {
        calls.push(["create", input]);
        return Promise.resolve({ ...session, ...input });
      },
    },
    capabilities,
  };
}

test("registry accepts external handlers with shared context, rejects duplicates and preserves error identity", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 }),
    harness = stub(),
    rpc = new RpcRegistry(harness, db);
  const failure = new HarnessError("owned", "Handler failure");
  try {
    rpc.register("external.directory", {
      params: () => "tstv1-session",
      handler(ctx, id) {
        assertEquals(ctx.harness, harness);
        assertEquals(ctx.directStore(), db);
        return ctx.sessionDirectory(id);
      },
    });
    assertEquals(
      await rpc.dispatch("external.directory", {}),
      "/authoritative",
    );
    assertThrows(
      () =>
        rpc.register("external.directory", {
          params: () => null,
          handler: () => "duplicate",
        }),
      HarnessError,
      "already registered",
    );
    rpc.register("external.failure", {
      params: () => null,
      handler() {
        throw failure;
      },
    });
    try {
      await rpc.dispatch("external.failure", {});
      throw new Error("Expected failure");
    } catch (error) {
      assertEquals(error, failure);
    }
    assertEquals(
      (await assertRejects(() => rpc.dispatch("unknown", []), HarnessError))
        .code,
      "params",
    );
    assertEquals(
      (await assertRejects(() => rpc.dispatch("unknown", {}), HarnessError))
        .code,
      "method",
    );
  } finally {
    await db.close();
  }
});

test("each optional registration contributes only its present capability and core sessions stay usable", async () => {
  const db = new OtkDb(await fixture(), [], { busyms: 5000 });
  const names = [
    "prompt",
    "shell",
    "commands",
    "history",
    "files",
    "agents",
    "models",
    "resources",
    "permissions",
    "questions",
    "revert",
    "usage",
  ] as const;
  const methods = [
    ["session.prompt", "session.abort", "session.withdraw"],
    ["session.shell"],
    ["commands.list", "session.command"],
    ["history.prompt", "history.list", "history.attachments"],
    ["find.files"],
    ["agents.list"],
    ["models.list"],
    ["resources.list"],
    ["permission.list", "permission.reply"],
    ["question.list", "question.reply", "question.reject"],
    ["session.revert"],
    ["usage.get"],
  ];
  try {
    const core = stub(), rpc = new RpcRegistry(core, db);
    for (const register of optional) register(rpc, core);
    assertEquals(rpc.methods(), []);
    registerSessions(rpc, core);
    // Q5 adds boundary coverage; coordinated session metadata is unchanged.
    const { load, ...value } = await rpc.dispatch("session.get", {
      sessionID: "tstv1-session",
    }) as import("@otk/protocol").RpcResult<"session.get">;
    assertEquals(value, await core.core.getSession("tstv1-session"));
    assertEquals(load.state, "complete");
    assertEquals(load.scope, {
      kind: "session-metadata",
      sessionID: "tstv1-session",
    });
    for (const group of methods) {
      for (const method of group) {
        assertEquals(
          (await assertRejects(() => rpc.dispatch(method, {}), HarnessError))
            .code,
          "method",
        );
      }
    }
    for (const [index, name] of names.entries()) {
      // Registration tests existence, never invokes a capability until dispatch.
      const harness = stub({ [name]: {} }),
        registered = new RpcRegistry(harness, db);
      for (const register of optional) register(registered, harness);
      assertEquals(registered.methods(), methods[index]);
    }
  } finally {
    await db.close();
  }
});

test("feature validators retain limits, optional strings, model/attachment, question and permission contracts", async () => {
  const calls: unknown[] = [],
    record = (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve();
    };
  const harness = stub({
    prompt: {
      prompt: (input) => record("prompt", input),
      abort: (id) => record("abort", id),
    },
    shell: {
      shell: (input) =>
        record("shell", input).then(() => ({
          messageID: "shell",
          state: "accepted" as const,
        })),
    },
    commands: {
      command: (input) =>
        record("command", input).then(() => ({
          messageID: "command",
          state: "accepted" as const,
        })),
      listCommands: () => Promise.resolve([]),
    },
    history: {
      entry: () => Promise.resolve(undefined),
      listHistory: () => Promise.resolve([]),
      attachments: () => Promise.resolve([]),
      attachment: () =>
        Promise.resolve({
          kind: "file",
          source: "upload",
          name: "x",
          mime: "text/plain",
          dataBase64: "",
        }),
    },
    files: {
      findFiles: (id, query) => {
        calls.push(["files", id, query]);
        return Promise.resolve([]);
      },
    },
    agents: { listAgents: () => Promise.resolve([]) },
    models: {
      listModels: (id) => {
        calls.push(["models", id]);
        return Promise.resolve({ providers: [], defaultState: "unknown" });
      },
    },
    resources: { listResources: () => Promise.resolve([]) },
    permissions: {
      listPermissions: () => Promise.resolve([]),
      replyPermission: (input) => record("permission", input),
    },
    questions: {
      listQuestions: () => Promise.resolve([]),
      answerQuestion: (id, answers) => record("question", id, answers),
    },
    revert: {
      revert: (id, message) => {
        calls.push(["revert", id, message]);
        return harness.core.getSession(id);
      },
    },
  }, calls);
  const db = new OtkDb(await fixture(), [
    prefsMigrations,
    frecencyMigrations,
  ], { busyms: 5000 });
  const rpc = new RpcRegistry(harness, db);
  registerSessions(rpc, harness);
  for (const register of optional) register(rpc, harness);
  registerPrefs(rpc, harness, new Prefs(db, prefsOptions));
  registerFrecency(rpc, harness, new Frecency(db, frecencyOptions));
  try {
    const invalid: [string, unknown, string][] = [
      ["session.get", {}, "Expected sessionID string"],
      ["models.list", { sessionID: 1 }, "Expected sessionID string"],
      ["models.list", { sessionID: "" }, "Expected sessionID string"],
      [
        "session.messages",
        { sessionID: "tstv1-s", limit: 0 },
        "Unknown message page parameter",
      ],
      [
        "session.messages",
        { sessionID: "tstv1-s", limit: 201 },
        "Unknown message page parameter",
      ],
      [
        "session.messages",
        { sessionID: "tstv1-s", limit: 1.5 },
        "Unknown message page parameter",
      ],
      [
        "session.messages",
        { sessionID: "tstv1-s", retryRecovery: "true" },
        "Invalid response retry intent",
      ],
      ["session.create", { directory: "" }, "Expected directory string"],
      ["session.prompt", { parts: [] }, "parts required"],
      ["session.prompt", {
        parts: [{ kind: "text", text: "x" }],
        mode: "shell",
      }, "Expected normal prompt mode"],
      [
        "session.shell",
        { sessionID: "tstv1-s", command: "x", model: [] },
        "Expected object",
      ],
      [
        "session.command",
        { parts: [{ kind: "text", text: "x" }] },
        "Commands accept file attachments only",
      ],
      [
        "question.reply",
        { requestID: "q", answers: [[1]] },
        "Expected question answer arrays",
      ],
      ["permission.reply", { reply: "invalid" }, "Invalid permission reply"],
      [
        "history.attachments",
        { refs: [{ messageID: "x" }] },
        "Expected partID string",
      ],
      [
        "prefs.set",
        { key: "unknown", value: true },
        "Invalid preference key or value",
      ],
    ];
    for (const [method, params, message] of invalid) {
      assertEquals(
        (await assertRejects(
          () => rpc.dispatch(method, params),
          HarnessError,
          message,
        )).code,
        "params",
      );
    }
    assertEquals(calls, []);
    await rpc.dispatch("session.messages", {
      sessionID: "tstv1-s",
      before: "opaque==",
    });
    await rpc.dispatch("session.create", {
      directory: "/project",
      title: "",
      parentID: "tstv1-parent",
    });
    const model = { provider: "p", model: "m" },
      parts = [{ kind: "text", text: "" }];
    assertEquals(
      await rpc.dispatch("session.prompt", {
        sessionID: "tstv1-s",
        parts,
        mode: "normal",
        model,
        agent: "",
        variant: "",
      }),
      null,
    );
    assertEquals(
      await rpc.dispatch("session.shell", {
        sessionID: "tstv1-s",
        command: "pwd",
        model,
      }),
      { messageID: "shell", state: "accepted" },
    );
    assertEquals(
      await rpc.dispatch("session.command", {
        sessionID: "tstv1-s",
        command: "test",
        parts: [],
        model,
      }),
      { messageID: "command", state: "accepted" },
    );
    assertEquals(
      await rpc.dispatch("find.files", { sessionID: "tstv1-s" }),
      [],
    );
    assertEquals(await rpc.dispatch("models.list", { sessionID: "tstv1-s" }), {
      defaultState: "unknown",
      providers: [],
    });
    assertEquals(
      await rpc.dispatch("session.abort", { sessionID: "tstv1-s" }),
      null,
    );
    assertEquals(
      await rpc.dispatch("question.reply", {
        requestID: "q",
        answers: [[], ["one"]],
      }),
      null,
    );
    assertEquals(
      await rpc.dispatch("question.reject", { requestID: "q" }),
      null,
    );
    assertEquals(
      await rpc.dispatch("permission.reply", {
        sessionID: "tstv1-s",
        requestID: "r",
        optionId: "always",
        message: "",
      }),
      null,
    );
    assertEquals(calls, [
      // Q5 supplies the atomic-page publication port beside the unchanged cursor.
      ["messages", "tstv1-s", { before: "opaque==", publish: "function" }],
      ["create", {
        directory: "/project",
        title: "",
        parentID: "tstv1-parent",
      }],
      ["prompt", {
        sessionID: "tstv1-s",
        messageID: undefined,
        parts,
        mode: "normal",
        model,
        agent: "",
        variant: "",
      }],
      ["shell", {
        sessionID: "tstv1-s",
        command: "pwd",
        agent: undefined,
        model,
      }],
      ["command", {
        sessionID: "tstv1-s",
        command: "test",
        arguments: "",
        agent: undefined,
        variant: undefined,
        parts: [],
        model,
      }],
      ["files", "tstv1-s", ""],
      ["models", "tstv1-s"],
      ["abort", "tstv1-s"],
      ["question", "q", [[], ["one"]]],
      ["question", "q", undefined],
      ["permission", {
        sessionID: "tstv1-s",
        requestID: "r",
        optionId: "always",
        message: "",
      }],
    ]);
  } finally {
    await db.close();
  }
});
