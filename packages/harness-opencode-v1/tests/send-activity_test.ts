// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertRejects } from "@std/assert";
import type { SessionID } from "@otk/contract";
import { cfg } from "../../../tests/support/config.ts";
import { Client } from "../client.ts";
import { sessionDirectory } from "../directory.ts";
import { mapIndex, mapSession } from "../map.ts";
import type { NativeSessionMetadata } from "../session-metadata.ts";
import { sessionReads } from "../sessions.ts";

const id = "opcv1-ses_send" as SessionID;
const raw = {
  id: "ses_send",
  title: "Send",
  directory: "/work",
  projectID: "project",
  time: { created: 1, updated: 2 },
};

function fixture(options: {
  status?: () => Promise<Response>;
  reverted?: boolean;
  previous?: NativeSessionMetadata;
} = {}) {
  const requests: string[] = [], lanes: string[] = [];
  let transcriptReads = 0, released = 0;
  const revert = {
    boundaryID: "msg_boundary",
    messageIDs: ["msg_boundary", "msg_tail"],
    prompt: {
      input: "staged prompt",
      time: 1,
      mode: "normal" as const,
      parts: [],
    },
    files: [{
      file: "a.ts",
      before: "old",
      after: "new",
      additions: 1,
      deletions: 1,
    }],
  };
  const client = new Client(
    cfg().harness,
    (input) => {
      const url = new URL(String(input));
      assertEquals(url.searchParams.get("directory"), raw.directory);
      requests.push(url.pathname);
      if (url.pathname === "/session/ses_send") {
        return Promise.resolve(Response.json({
          ...raw,
          ...(options.reverted
            ? { revert: { messageID: revert.boundaryID } }
            : {}),
        }));
      }
      assertEquals(url.pathname, "/session/status");
      return options.status?.() ?? Promise.resolve(Response.json({}));
    },
    (ready) => ready,
    (_signal, lane) => {
      lanes.push(lane);
      assertEquals(
        lane,
        "control",
        "Activity refresh must not wait for background admission",
      );
      return Promise.resolve(() => released++);
    },
  );
  const directory = sessionDirectory(() => raw.directory, () => {
    throw new Error("Do not resolve through an unrelated native lane");
  });
  const reads = sessionReads(client, directory, {
    session() {
      transcriptReads++;
      if (!options.reverted) {
        throw new Error("Scalar activity refresh must not open the transcript");
      }
      return Promise.resolve({ ...mapSession(raw), revert });
    },
  }, () => {
    throw new Error("Scalar activity refresh must not list sessions");
  }, () => options.previous);
  return {
    reads,
    requests,
    lanes,
    revert,
    get transcriptReads() {
      return transcriptReads;
    },
    get released() {
      return released;
    },
  };
}

for (const purpose of ["send", "hydrate"] as const) {
  for (const state of ["idle", "busy", "retry"] as const) {
    Deno.test(`2.437 V1 ${purpose} refreshes ${state} activity on the control lane without transcript reads`, async () => {
      const retry = { attempt: 2, message: "retrying", next: 50 };
      const previous = {
        ...mapIndex(raw),
        activityAuthority: "stale" as const,
        activity: {
          completion: { pending: ["helper"], continuation: ["own-turn"] },
        },
      };
      const f = fixture({
        previous,
        status: () =>
          Promise.resolve(Response.json(
            state === "idle" ? {} : { [raw.id]: { type: state, ...retry } },
          )),
      });
      const { session } = await f.reads.get({ id, purpose }, {
        signal: new AbortController().signal,
      });
      assertEquals(session.id, id);
      assertEquals(session.activityAuthority, "current");
      assertEquals(
        session.activity?.state,
        state === "retry" ? "retrying" : state,
      );
      assertEquals(session.activity?.completion, previous.activity.completion);
      assertEquals(session.retry, state === "retry" ? retry : undefined);
      assertEquals(f.requests, ["/session/ses_send", "/session/status"]);
      assertEquals(f.lanes, ["control", "control"]);
      assertEquals(f.released, 2);
      assertEquals(f.transcriptReads, 0);
    });
  }
}

Deno.test("2.437 V1 failed activity reads never claim idle authority", async () => {
  const f = fixture({
    status: () => Promise.resolve(new Response("Unavailable", { status: 503 })),
  });
  await assertRejects(() =>
    f.reads.get({ id, purpose: "send" }, {
      signal: new AbortController().signal,
    })
  );
  assertEquals(f.requests, ["/session/ses_send", "/session/status"]);
  assertEquals(f.released, 2);
});

for (const statuses of [null, [], { [raw.id]: { type: "future" } }]) {
  Deno.test(`2.437 V1 malformed activity ${JSON.stringify(statuses)} never becomes current idle`, async () => {
    const f = fixture({
      status: () => Promise.resolve(Response.json(statuses)),
    });
    await assertRejects(() =>
      f.reads.get({ id, purpose: "send" }, {
        signal: new AbortController().signal,
      })
    );
    assertEquals(f.released, 2);
  });
}

Deno.test("2.437 V1 activity reads honor cancellation before and during the scalar refresh", async () => {
  const controller = new AbortController();
  const f = fixture({
    status() {
      controller.abort();
      return Promise.resolve(Response.json({}));
    },
  });
  await assertRejects(() =>
    f.reads.get({ id, purpose: "hydrate" }, {
      signal: controller.signal,
    })
  );
  assertEquals(f.requests, ["/session/ses_send", "/session/status"]);
  assertEquals(f.released, 2);
  const before = fixture();
  await assertRejects(() =>
    before.reads.get({ id, purpose: "send" }, {
      signal: controller.signal,
    })
  );
  assertEquals(before.requests, []);
});

for (const purpose of ["send", "hydrate"] as const) {
  Deno.test(`2.437 V1 ${purpose} preserves staged-branch safety without making metadata hydration open history`, async () => {
    const f = fixture({ reverted: true });
    const { session } = await f.reads.get({ id, purpose }, {
      signal: new AbortController().signal,
    });
    assertEquals(session.activityAuthority, "current");
    assertEquals(session.activity?.state, "idle");
    if (purpose === "send") {
      assertEquals(session.revert, f.revert);
      assertEquals(f.transcriptReads, 1);
    } else {
      assertEquals(f.transcriptReads, 0);
    }
  });
}
