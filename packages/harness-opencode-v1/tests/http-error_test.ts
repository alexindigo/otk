// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { isSessionNotFound } from "@otk/harness";
import {
  Client,
  HttpFailure,
  missingResource,
  NativeRequestFailure,
} from "../client.ts";

Deno.test("native HTTP errors preserve both reason envelopes and use a plain fallback instead of JSON", async () => {
  for (
    const [body, status, expected] of [
      [
        {
          name: "NotFoundError",
          data: {
            message: "Message not found: msg_missing",
            ref: "legacy-ref",
          },
        },
        404,
        {
          message: "That message is no longer in the session.",
          kind: "NotFoundError",
          ref: "legacy-ref",
        },
      ],
      [
        {
          _tag: "SessionBusyError",
          sessionID: "ses_busy",
          message: "Session is busy: ses_busy",
        },
        409,
        {
          message: "The session is working. Try again when it finishes.",
          kind: "SessionBusyError",
        },
      ],
      [
        {
          _tag: "UnknownError",
          message: "Native operation failed",
          ref: "native-ref",
        },
        500,
        {
          kind: "UnknownError",
          message: "Request failed (HTTP 500).",
          ref: "native-ref",
        },
      ],
      [{ name: "UnknownError", data: { detail: "internal object" } }, 500, {
        message: "Request failed (HTTP 500).",
        kind: "UnknownError",
      }],
      [{ message: "" }, 500, { message: "Request failed (HTTP 500)." }],
      [{}, 500, { message: "Request failed (HTTP 500)." }],
    ] as const
  ) {
    const client = new Client({
      url: "http://fixture",
      username: "",
      password: "",
      db: "",
      heartbeattimeout: 25,
      reconnectmax: 30,
      requestms: 60000,
    }, () => Promise.resolve(Response.json(body, { status })));
    const classified = await assertRejects(
      () => client.json("/session/test/revert", { lane: "interactive" }),
      NativeRequestFailure,
    );
    const failure = classified.original;
    assert(failure instanceof HttpFailure);
    assertEquals(failure.status, status);
    assertEquals(failure.message, expected.message);
    assertEquals(failure.detail, expected);
  }
});

const mapped = [
  [
    "SessionBusyError",
    409,
    "The session is working. Try again when it finishes.",
  ],
  ["MessageNotFoundError", 404, "That message is no longer in the session."],
  ["SessionNotFoundError", 404, "That session is no longer available."],
  [
    "PermissionNotFoundError",
    404,
    "That permission request is no longer pending.",
  ],
  ["QuestionNotFoundError", 404, "That question is no longer pending."],
  ["PtyNotFoundError", 404, "That terminal is no longer available."],
  ["ProjectNotFoundError", 404, "That project is no longer available."],
  ["ProviderNotFoundError", 404, "That provider is no longer available."],
  ["ModelNotFoundError", 404, "That model is no longer available."],
  ["McpServerNotFoundError", 404, "That MCP server is no longer available."],
] as const;

async function failure(body: unknown, status = 500) {
  const client = new Client({
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 60000,
  }, () => Promise.resolve(Response.json(body, { status })));
  const classified = await assertRejects(
    () => client.json("/session/test/revert", { lane: "interactive" }),
    NativeRequestFailure,
  );
  assert(classified.original instanceof HttpFailure);
  return classified.original;
}

for (const [kind, status, message] of mapped) {
  for (const legacy of [false, true]) {
    Deno.test(`${kind} maps ${legacy ? "legacy" : "native"} diagnostics to user language without identities`, async () => {
      for (
        const reason of ["Internal ses_private msg_private", "", undefined]
      ) {
        const detail = {
          sessionID: "ses_private",
          messageID: "msg_private",
          requestID: "request-private",
          projectID: "opaque-project-hash",
          providerID: "private-provider",
          modelID: "private-model",
          ptyID: "pty_private",
          name: "private-mcp",
          message: reason,
          ref: "diagnostic-reference",
        };
        const error = await failure(
          legacy ? { name: kind, data: detail } : { ...detail, _tag: kind },
          status,
        );
        assertEquals(error.message, message);
        assertEquals(error.detail, {
          message,
          kind,
          ref: "diagnostic-reference",
          // Only native's session verdict is carried as a missing session.
          ...(kind === "SessionNotFoundError"
            ? { missing: "session" as const }
            : {}),
        });
      }
    });
  }
}

Deno.test("legacy not-found diagnostics identify the unavailable item without copying its ID", async () => {
  for (
    const [reason, message] of [
      [
        "Message not found: msg_private",
        "That message is no longer in the session.",
      ],
      [
        "Session not found: ses_private",
        "That session is no longer available.",
      ],
      [
        "Part not found: prt_private",
        "That message part is no longer in the session.",
      ],
      [
        "Resource not found: /state/message/ses_private/msg_private.json",
        "That message is no longer in the session.",
      ],
      [
        "Resource not found: /state/session/project/ses_private.json",
        "That session is no longer available.",
      ],
      [
        "Resource not found: opaque-private-key",
        "The requested item is no longer available.",
      ],
    ]
  ) {
    const error = await failure({
      name: "NotFoundError",
      data: { message: reason },
    }, 404);
    assertEquals(error.message, message);
    assertEquals(error.detail.message, message);
  }
});

Deno.test("unmapped native reasons remain diagnostic causes and never become display copy", async () => {
  for (
    const kind of [
      "InvalidRequestError",
      "UnauthorizedError",
      "ForbiddenError",
      "ConflictError",
      "UpstreamError",
      "ServiceUnavailableError",
      "TimeoutError",
      "UnknownError",
      "InvalidCursorError",
      "PtyForbiddenError",
      "FutureNativeError",
    ]
  ) {
    for (
      const prefix of [
        "job",
        "evt",
        "ses",
        "msg",
        "per",
        "que",
        "prt",
        "pty",
        "tool",
        "wrk",
      ]
    ) {
      const error = await failure({
        _tag: kind,
        message: `Failure for ${prefix}_private`,
      });
      assertEquals(error.message, "Request failed (HTTP 500).");
      assertEquals(error.detail.message, error.message);
    }
    for (const legacy of [false, true]) {
      const detail = {
        message: "Cannot load opaque-private-key",
        sessionID: "opaque-private-key",
      };
      const error = await failure(
        legacy ? { name: kind, data: detail } : { _tag: kind, ...detail },
      );
      assertEquals(error.message, "Request failed (HTTP 500).");
    }
    const readable = await failure({
      _tag: kind,
      message: "The upstream service is unavailable.",
    });
    assertEquals(readable.message, "Request failed (HTTP 500).");
    assert(
      String(readable.cause).includes("The upstream service is unavailable."),
    );
  }
});

Deno.test("missingResource names the resource a not-found is about, message paths first", () => {
  assertEquals(missingResource("SessionNotFoundError", ""), "session");
  assertEquals(missingResource("MessageNotFoundError", ""), "message");
  assertEquals(missingResource("PtyNotFoundError", ""), "other");
  assertEquals(missingResource("SessionBusyError", ""), undefined);
  assertEquals(missingResource(undefined, "Session not found: x"), undefined);
  for (
    const [reason, resource] of [
      ["Session not found: ses_x", "session"],
      ["Resource not found: /state/session/project/ses_x.json", "session"],
      ["Resource not found: /state/message/ses_x/msg_y.json", "message"],
      ["Resource not found: /state/part/msg_y/prt_z.json", "part"],
      ["Resource not found: opaque", "other"],
    ] as const
  ) assertEquals(missingResource("NotFoundError", reason), resource);
});

Deno.test("only native's missing-session verdict is marked as a missing session", async () => {
  const classify = async (body: unknown, status: number) => {
    const client = new Client({
      url: "http://fixture",
      username: "",
      password: "",
      db: "",
      heartbeattimeout: 25,
      reconnectmax: 30,
      requestms: 60000,
    }, () => Promise.resolve(Response.json(body, { status })));
    return await assertRejects(
      () => client.json("/session/ses_x/message", { lane: "interactive" }),
      NativeRequestFailure,
    );
  };
  assertEquals(
    isSessionNotFound(
      await classify({
        name: "NotFoundError",
        data: { message: "Session not found: ses_x" },
      }, 404),
    ),
    true,
  );
  assertEquals(
    isSessionNotFound(await classify({ _tag: "SessionNotFoundError" }, 404)),
    true,
  );
  assertEquals(
    isSessionNotFound(
      await classify({
        name: "NotFoundError",
        data: { message: "Message not found: msg_y" },
      }, 404),
    ),
    false,
  );
  assertEquals(
    isSessionNotFound(await classify({ _tag: "SessionBusyError" }, 409)),
    false,
  );
});
