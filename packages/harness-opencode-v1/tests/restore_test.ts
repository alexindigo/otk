// SPDX-License-Identifier: LGPL-3.0-only
import {
  testPublication,
  withTestReports,
} from "../../../tests/support/transcript-publication.ts";
import { cfg } from "../../../tests/support/config.ts";
import { fixtureMessagePolicy } from "../../../tests/support/message-pages.ts";
import { assertEquals } from "@std/assert";
import { OpencodeV1Adapter as Opencode1Adapter } from "../adapter.ts";
import { tempDir, test } from "../../../tests/support/resources.ts";
import { join } from "@std/path";
test("restore resolves its directory and posts unrevert before returning authoritative session", async () => {
  const calls: unknown[] = [];
  const adapter = withTestReports(
    Opencode1Adapter,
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
    testPublication(fixtureMessagePolicy),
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
  try {
    const restored = await adapter.capabilities.restore!.restore("opcv1-s");
    // Message deletion and revert cleanup emit the same event on this harness.
    assertEquals(Reflect.get(adapter.capabilities, "revertCommit"), undefined);
    assertEquals(Reflect.get(restored, "revertCommitted"), undefined);
    assertEquals(restored.revert, undefined);
    assertEquals(calls, [["/session/s", "GET", null], [
      "/session/s/unrevert",
      "POST",
      "/project",
    ], ["/session/s", "GET", null]]);
  } finally {
    await adapter.core.stop();
  }
});
