// SPDX-License-Identifier: LGPL-3.0-only
import { V2Client } from "../client.ts";
import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import { test } from "../../../tests/support/resources.ts";
import { hostedTranscript } from "./hosted-transcript-fixture.ts";
import type { SessionID } from "@otk/contract";
import {
  executionFailureID,
  failureFingerprint,
  operationFailureID,
  requestFailureFacts,
  requestFailureRecord,
} from "../request-failure.ts";
import { V2RequestRetention } from "../request-retention.ts";
import { requestFailureCases } from "../../../tests/support/request-failure-cases.ts";
import { V2OperationFailure } from "../native-failures.ts";

const service = {
  endpoint: { url: "http://127.0.0.1:42" },
  version: "2.2.6",
  pid: 42,
};
requestFailureCases("v2", {
  operationFailure: V2OperationFailure,
  submit: (fetcher) =>
    new V2Client(service, 1000, new AbortController().signal, fetcher).effect(
      (api) => api.session.prompt({ sessionID: "ses_one", text: "draft" }),
    ),
  credentialFacts: (raw) =>
    new V2Client(
      {
        ...service,
        endpoint: {
          ...service.endpoint,
          auth: {
            type: "basic",
            username: "opencode",
            password: "fixture-private-password",
          },
        },
      },
      1000,
      new AbortController().signal,
    ).failureFacts(raw),
  facts: requestFailureFacts,
  record: requestFailureRecord,
  retain: async (message) => {
    const retention = new V2RequestRetention();
    await retention.put({
      id: message.id.replace(/^request:/, ""),
      sessionID: message.sessionID,
      outcome: message,
      position: { after: 0, rank: 1, basis: "stream" },
    });
    return await retention.page(
      message.sessionID,
      undefined,
      10,
    ) as ReturnType<typeof requestFailureRecord>[];
  },
});

test("durable failure IDs come from the native fact or the operation, never from chance", () => {
  const print = failureFingerprint("s", 5, "native.execution", "Limit");
  assertEquals(print, failureFingerprint("s", 5, "native.execution", "Limit"));
  for (
    const other of [
      failureFingerprint("t", 5, "native.execution", "Limit"),
      failureFingerprint("s", 6, "native.execution", "Limit"),
      failureFingerprint("s", 5, "native.rejected", "Limit"),
      failureFingerprint("s", 5, "native.execution", undefined),
    ]
  ) assertNotEquals(print, other);
  assertEquals(executionFailureID("s", "msg_1", 5, "x"), "execution:evt_1");
  assertEquals(
    executionFailureID("s", undefined, 5, "Limit"),
    `execution:${print}`,
  );
  const failure = {
    code: "native.execution",
    retry: "none" as const,
    diagnosticID: "attempt",
    facts: { reason: "Limit" },
  };
  assertEquals(
    operationFailureID("s", "intent", 5, failure),
    "operation:intent",
  );
  assertEquals(
    operationFailureID("s", undefined, 5, failure),
    `operation:${print}`,
  );
  const record = requestFailureRecord(
    "s",
    failure,
    5,
    undefined,
    "operation:a",
  );
  assertEquals(record.id, "request:failure:operation:a");
  assertEquals(record.parts[0].failure.diagnosticID, "attempt");
});

test("V2 repeating a refused operation replaces its record; another operation adds one", async () => {
  let refusals = 0;
  const { host: { native } } = await hostedTranscript((path) => {
    if (path === "/api/session/ses_one") {
      return Response.json({
        data: {
          id: "ses_one",
          projectID: "project",
          location: { directory: "/repo" },
          time: { created: 1, updated: 1 },
        },
      });
    }
    if (path.endsWith("/message")) {
      return Response.json({ data: [], cursor: {} });
    }
    if (!path.endsWith("/compact")) return;
    return Response.json({
      _tag: "InvalidRequestError",
      message: `Refused ${++refusals}`,
    }, { status: 400 });
  }, {});
  const id = "opcv2-ses_one" as SessionID;
  const model = { provider: "provider", model: "model" };
  const compact = (intent: string) =>
    assertRejects(() =>
      native.capabilities["sessions.actions"]!.compact!({ id, model }, {
        signal: new AbortController().signal,
        operation: {
          intent,
          beforeEffect: () => Promise.resolve(),
          checkpoint: () => Promise.resolve(),
          progress() {},
          wait: ({ until }) => until,
        },
      })
    );
  const records = async () =>
    (await native.transcript.requests.page(id, undefined, 10)).map((row) => [
      row.id,
      row.parts[0].kind === "external" && row.parts[0].failure?.facts?.reason,
    ]).sort();
  await compact("intent-a");
  await compact("intent-a");
  assertEquals(await records(), [
    ["request:failure:operation:intent-a", "Refused 2"],
  ]);
  await compact("intent-b");
  assertEquals(await records(), [
    ["request:failure:operation:intent-a", "Refused 2"],
    ["request:failure:operation:intent-b", "Refused 3"],
  ]);
});
