// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { V2Client } from "../client.ts";
import type { NativeSession } from "../messages.ts";
import { emptyForkCreateInput, sessionActions } from "../session-actions.ts";

function rawSession(
  id: string,
  parentID?: string,
): NativeSession {
  return {
    id,
    ...(parentID ? { parentID } : {}),
    projectID: "proj",
    title: parentID ? "Child session" : "Root session",
    location: { directory: "/katana" },
    cost: 0,
    tokens: {
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    time: { created: 1, updated: 2 },
  };
}

Deno.test("emptyForkCreateInput keeps parentID for child sessions and location for root sessions", () => {
  assertEquals(
    emptyForkCreateInput(rawSession("ses_root")),
    { location: { directory: "/katana" }, title: "Root session" },
  );
  assertEquals(
    emptyForkCreateInput(rawSession("ses_child", "ses_parent")),
    { parentID: "ses_parent", title: "Child session" },
  );
});

Deno.test("V2 sessionActions.fork preserves parentID on empty child-session fallback", async () => {
  const createdPayloads: unknown[] = [];
  const child = rawSession("ses_child", "ses_parent");
  const forked = rawSession("ses_child_fork", "ses_parent");
  const api = {
    session: {
      get: () => Promise.resolve(child),
      create: (payload: unknown) => {
        createdPayloads.push(payload);
        return Promise.resolve(forked);
      },
      fork: () => Promise.reject(new Error("Unexpected non-empty fork")),
    },
    message: {
      list: () => Promise.resolve({ data: [], cursor: { next: null } }),
    },
  };
  const client = {
    sequence: (_id: string, run: () => Promise<unknown>) => run(),
    read: <T>(run: (clientApi: typeof api) => Promise<T>) => run(api),
    effect: <T>(run: (clientApi: typeof api) => Promise<T>) => run(api),
  } as unknown as V2Client;
  const observed: NativeSession[] = [];
  const { sessionActions: actions } = sessionActions({
    client: () => client,
    observed: (raw) => observed.push(raw),
    removed: () => Promise.resolve(),
  });
  const result = await actions.fork("opcv2-ses_child");
  assertEquals(createdPayloads, [
    { parentID: "ses_parent", title: "Child session" },
  ]);
  assertEquals(result.parentID, "opcv2-ses_parent");
  assertEquals(observed, [forked]);
});
