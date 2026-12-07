// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { opencodeV1ReadCodecs } from "@otk/harness-opencode-v1";
import { opencodeV2ReadCodecs } from "@otk/harness-opencode-v2-server";
import { DigestBridge } from "../../core/digest/bridge.ts";
import { cfg } from "../support/config.ts";
import { resources, tempDir, test } from "../support/resources.ts";

for (const provider of ["opencode-v1", "opencode-v2-server"] as const) {
  test(`@load @sessions @transport ${provider} worker settles an in-flight session list overtaken by bootstrap`, async () => {
    const root = await tempDir("list-generation-");
    const directory = join(root, "project");
    await Deno.mkdir(directory);
    const db = join(root, "absent.db");
    const v1 = provider === "opencode-v1";
    const listPath = v1 ? "/experimental/session" : "/api/session";
    const registration = { version: "2.2.6", pid: 42 };
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    const scopedRequests: string[] = [];
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      async (request) => {
        const url = new URL(request.url);
        const path = url.pathname;
        if (path === listPath && request.method === "GET") {
          // Discovery is a separate unscoped read, never a demand attempt.
          if (url.searchParams.get("directory") !== directory) {
            return Response.json(v1 ? [] : { data: [], cursor: {} });
          }
          scopedRequests.push(url.search);
          const first = scopedRequests.length === 1;
          const row = {
            id: first ? "ses_stale" : "ses_fresh",
            projectID: "list-project",
            title: first ? "Retired list row" : "Fresh list row",
            time: { created: 1, updated: 2 },
          };
          if (first) {
            entered.resolve(url.search);
            await release.promise;
          }
          if (v1) return Response.json([{ ...row, directory }]);
          return Response.json({
            data: [{ ...row, location: { directory } }],
            cursor: {},
          });
        }
        if (v1 && path === "/global/health") {
          return Response.json({ healthy: true, version: "1.19.3" });
        }
        if (v1 && path === "/project") {
          return Response.json([{ id: "list-project", worktree: directory }]);
        }
        if (!v1 && path === "/api/info") return Response.json(registration);
        if (!v1 && path === "/api/project") return Response.json([]);
        if (!v1 && /^\/api\/session\/ses_(stale|fresh)\/message$/.test(path)) {
          return Response.json({ data: [], cursor: {} });
        }
        return new Response(null, { status: 404 });
      },
    );
    resources().defer("session-list fixture HTTP server", async () => {
      release.resolve();
      await server.shutdown();
    });

    const url = `http://127.0.0.1:${server.addr.port}`;
    const serviceFile = join(root, "service.json");
    if (!v1) {
      await Deno.writeTextFile(
        serviceFile,
        JSON.stringify({ ...registration, url }),
      );
    }
    const settings = cfg();
    const diagnostics: string[] = [];
    const published = new Set<string>();
    const bridge = new DigestBridge({
      provider,
      statePath: join(root, "state"),
      reads: v1 ? opencodeV1ReadCodecs : opencodeV2ReadCodecs,
      native: v1
        ? {
          harness: { ...settings.harness, url, db },
          index: settings.index,
          attachments: settings.attachments,
        }
        : {
          serviceFile,
          db,
          requestms: settings.harness.requestms,
          attachments: settings.attachments,
        },
      policy: settings.digest,
      metadata(rows) {
        for (const row of rows) published.add(row.id);
      },
      publish: ({ sessionID }) => published.add(sessionID),
      diagnostic: (error) => diagnostics.push(error.message),
    });
    const stop = resources().defer(
      "session-list digest worker",
      () => bridge.stop(),
    );
    await bridge.start();
    const owner = new AbortController(), signal = owner.signal;
    const pending = bridge.read("sessions.list", { directory, limit: 1 }, {
      owner: "held-session-list",
      priority: "user",
      signal,
    });
    const premature = pending.then(() => {
      throw new Error("Session-list demand resolved before its HTTP reply");
    });
    const fresh = `${v1 ? "opcv1" : "opcv2"}-ses_fresh`;
    let firstRequest: string;
    try {
      firstRequest = await Promise.race([entered.promise, premature]);
      // The worker applies the connection reset before completing projects.
      await Promise.race([bridge.projects(1, signal), premature]);
      assertEquals(scopedRequests, [firstRequest], "first reply is still held");
      release.resolve();

      const page = await pending;
      assertEquals(page.items.map((row) => row.id), [fresh]);
      assertEquals(page.older, null);
    } finally {
      release.resolve();
      owner.abort();
      await Promise.allSettled([pending]);
    }
    await stop();
    assertEquals(scopedRequests, [firstRequest, firstRequest]);
    assertEquals([...published], [fresh], "only the fresh row was published");
    assertEquals(
      diagnostics.filter((message) => message.startsWith("Provider read:")),
      [],
    );
  });
}
