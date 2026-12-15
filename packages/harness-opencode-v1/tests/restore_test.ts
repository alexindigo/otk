// SPDX-License-Identifier: LGPL-3.0-only
import type { InstanceID, SessionID } from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { assertEquals } from "@std/assert";
import { registration } from "../registration.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { join } from "@std/path";
test("restore resolves its directory and posts unrevert before returning authoritative session", async () => {
  const calls: unknown[] = [];
  const backend = registration(
    {
      ...cfg(),
      harness: {
        url: "http://fixture",
        username: "",
        password: "",
        db: join(await tempDir("restore-"), "missing.db"),
        heartbeattimeout: 25,
        reconnectmax: 30,
        requestms: 60000,
      },
      index: { days: 30 },
      messages: fixtureMessagePolicy,
    },
    (input, init) => {
      const url = new URL(String(input));
      calls.push([
        url.pathname,
        init?.method ?? "GET",
        url.searchParams.get("directory"),
      ]);
      return Promise.resolve(Response.json(
        url.pathname.endsWith("/unrevert") ? true : {
          id: "s",
          title: "S",
          directory: "/project",
          projectID: "p",
          time: { created: 1, updated: 2 },
        },
      ));
    },
  );
  const call = { signal: new AbortController().signal };
  const adapter = backend.create({
    instanceID: "host" as InstanceID,
    log() {},
    report: {
      open: function open() {
        return { stream: "restore" };
      },
      close() {},
      status() {},
      projects() {},
      sessions() {},
      transcript() {},
      requests() {},
    },
  });
  try {
    const { session: restored } = await adapter.capabilities!.restore!.restore!(
      {
        id: "opcv1-s" as SessionID,
      },
      call,
    );
    // Message deletion and revert cleanup emit the same event on this harness.
    assertEquals(adapter.capabilities!["revert.commit"], undefined);
    assertEquals(Reflect.get(restored, "revertCommitted"), undefined);
    assertEquals(restored.revert, undefined);
    assertEquals(calls, [["/session/s", "GET", null], [
      "/session/s/unrevert",
      "POST",
      "/project",
    ], ["/session/s", "GET", null]]);
  } finally {
    await adapter.stop({ intent: "detach" }, call);
  }
});
