// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import type { Harness } from "@otk/harness";
import { OperationFailure } from "@otk/protocol";
import { startApplication } from "../../../application.ts";
import { config, InstanceRegistry } from "../../../core/mod.ts";
import { describeInstance } from "../../../harness-selection.ts";
import { fixturePage } from "../../support/message-pages.ts";
import { test } from "../../support/resources.ts";
import { defaultsPath, fixture } from "./support.ts";

function backend(directory: string): Harness {
  return {
    capabilities: {},
    core: {
      kind: "fixture",
      version: "1",
      start: (sink) => {
        sink.connection?.("connected");
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
      subscriptions() {},
      getSession: () => Promise.reject(new Error("unused")),
      identities: (keys) =>
        Promise.resolve(keys.map((id) => ({ id, directory }))),
      listChildren: () => Promise.resolve([]),
      listSessions: () =>
        Promise.resolve({ items: [], older: null, generation: "fixture" }),
      listMessages: (id) => Promise.resolve(fixturePage(id)),
      createSession: () => Promise.reject(new Error("unused")),
    },
  };
}

test("private discovery registrations stay outside preview authority for every instance", async () => {
  const root = await fixture();
  const environment = { HOME: root, XDG_STATE_HOME: join(root, "state") };
  const hostPath = join(environment.XDG_STATE_HOME, "opencode/service.json");
  const additionalPath = join(root, "profile/registration.json");
  const settings = config({ defaultsPath, env: environment });
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.images.roots = [root];
  const instances = new InstanceRegistry<{
    id: string;
    kind: string;
    protectedLocalPaths?: readonly string[];
  }>(
    describeInstance(
      settings,
      { kind: "opencode-v1", version: "fixture" },
      environment,
    ),
    backend(root),
  );
  const sessionID = "tstv1-preview";
  const app = await startApplication(settings, instances, root, {
    environment,
  });
  try {
    const rpc = (method: string, params: object) =>
      app.connections.rpc.dispatch(method, { sessionID, ...params });
    const paths = [hostPath, additionalPath];
    // An authorization rejection must not probe even a nonexistent registered name.
    const realPath = Deno.realPath;
    const probed: string[] = [];
    Deno.realPath = (path) => {
      if (paths.includes(String(path))) probed.push(String(path));
      return realPath(path);
    };
    try {
      await assertRejects(
        () => rpc("file.preview", { path: hostPath }),
        OperationFailure,
      );
      assertEquals(probed, []);
      app.ownership.scope(instances.default.publication()).claim(sessionID);
      instances.add({
        id: "profile",
        kind: "fixture",
        protectedLocalPaths: [additionalPath],
      }, backend(root));
      assertEquals(
        await rpc("file.images", { paths }),
        paths.map((path) => ({
          path,
          status: "unavailable",
          reason: "denied",
        })),
      );
      await assertRejects(
        () => rpc("file.preview", { path: additionalPath }),
        OperationFailure,
      );
      assertEquals(probed, []);
    } finally {
      Deno.realPath = realPath;
    }
  } finally {
    await app.stop();
  }
});

test("the loader's selected fallback operator config stays private inside a preview root", async () => {
  const root = await fixture();
  const overlayPath = join(root, "operator.toml");
  await Deno.writeTextFile(overlayPath, '[log]\nlevel="warn"\n');
  const environment = { HOME: root };
  const settings = config({ defaultsPath, overlayPath, env: environment });
  assertEquals(settings.log.level, "warn");
  settings.server.port = 0;
  settings.auth.type = "none";
  settings.images.roots = [root];
  const app = await startApplication(
    settings,
    InstanceRegistry.standalone(backend(root)),
    root,
    { environment },
  );
  try {
    const sessionID = "tstv1-preview";
    // Distinguish denial before the open from a later read failure, without
    // reading the configured file through the preview service.
    const facts = await app.connections.rpc.dispatch("file.images", {
      sessionID,
      paths: [overlayPath],
    });
    assertEquals(facts, [{
      path: overlayPath,
      status: "unavailable",
      reason: "denied",
    }]);
    await assertRejects(
      () =>
        app.connections.rpc.dispatch("file.preview", {
          sessionID,
          path: overlayPath,
        }),
      OperationFailure,
    );
    assertEquals(
      await app.connections.rpc.dispatch("file.stat", {
        sessionID,
        paths: [overlayPath],
      }),
      [{ path: overlayPath, status: "absent" }],
    );
    await Deno.writeTextFile(join(root, "ordinary.txt"), "ordinary preview");
    assertEquals(
      await app.connections.rpc.dispatch("file.preview", {
        sessionID,
        path: "ordinary.txt",
      }),
      {
        kind: "text",
        name: "ordinary.txt",
        resolved: join(root, "ordinary.txt"),
        size: 16,
        text: "ordinary preview",
        truncated: false,
        lang: "txt",
      },
    );
  } finally {
    await app.stop();
  }
});
