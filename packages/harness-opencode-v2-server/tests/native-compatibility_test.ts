// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { isOpencodeV2Version } from "../native-compatibility.ts";
import { knownSessionEvent, Messages, nativeCursor } from "../messages.ts";
import type { V2Client } from "../client.ts";

Deno.test("first-token updates the existing assistant message instead of creating a history row", () => {
  assertEquals(knownSessionEvent("session.step.first-token"), true);
  assertEquals(knownSessionEvent("session.step.future"), false);
});

Deno.test("V2 accepts the entire major and identifies unreadable versions", () => {
  for (const version of ["2.0.0", "2.2.6", "2.5.1", "2.5.1-dev", "2.90.3"]) {
    assertEquals(isOpencodeV2Version(version), true, version);
  }
  for (const version of ["1.19.3", "3.0.0", "2.unknown", "", undefined]) {
    assertEquals(isOpencodeV2Version(version), false, String(version));
  }
});

Deno.test("anchored paging requires a real matching continuation for the active generation", async () => {
  let requests = 0;
  let cursor = "opaque";
  const fixture = () => ({
    read: (run: (api: unknown) => unknown) =>
      run({
        message: {
          list: () => {
            requests++;
            return Promise.resolve({
              data: [{ id: "msg_anchor" }],
              cursor: { next: cursor },
            });
          },
        },
      }),
  } as unknown as V2Client);
  let source = fixture();
  const reader = new Messages(() => source);
  const session = "opcv2-ses_scope";
  const signal = new AbortController().signal;
  assertEquals(await reader.supportsAnchoredPaging(session, signal), false);
  cursor = nativeCursor("msg_anchor");
  assertEquals(await reader.supportsAnchoredPaging(session, signal), false);
  assertEquals(requests, 1);
  source = fixture();
  assertEquals(await reader.supportsAnchoredPaging(session, signal), true);
  assertEquals(requests, 2);
});
