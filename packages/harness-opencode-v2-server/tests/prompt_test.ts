// SPDX-License-Identifier: LGPL-3.0-only
import type { PromptInput } from "../submission-facts.ts";
import { V2OperationFailure as OperationFailure } from "../native-failures.ts";
import { ascendingID } from "../native-identity.ts";
import { assert, assertEquals, assertMatch, assertRejects } from "@std/assert";
import type { ActionOperation } from "../native-operation.ts";
import { callAction, V2Client } from "../client.ts";
import { postAdmissionBudget, preparePrompt, V2Prompt } from "../prompt.ts";
import { selectAction, sessionActions } from "../session-actions.ts";
import {
  appliedSelection,
  deliberateSelection,
  nativeApplied,
  runningAgent,
  selectionChanges,
} from "../selection.ts";
import type { NativeSession } from "../messages.ts";
import { INBOX_CANCEL_SETTLED_TAGS } from "../prompt.ts";

for (const tag of INBOX_CANCEL_SETTLED_TAGS) {
  for (const promoted of [false, true]) {
    Deno.test(`withdraw verifies exact evidence after ${tag}, promoted=${promoted}`, async () => {
      let queued = true;
      const order: string[] = [];
      const client = new V2Client(
        {
          endpoint: { url: "http://localhost:4000" },
          pid: 1,
          version: "2.5.1",
        },
        1000,
        new AbortController().signal,
        (input, init) => {
          const path = new URL(String(input)).pathname;
          if (init?.method === "DELETE") {
            queued = false;
            order.push("cancel");
            return Promise.resolve(
              Response.json({ _tag: tag, message: "already promoted" }, {
                status: 409,
              }),
            );
          }
          if (path.endsWith("/inbox")) {
            order.push("inbox");
            return Promise.resolve(
              Response.json({ data: queued ? [{ id: messageID }] : [] }),
            );
          }
          order.push("history");
          return Promise.resolve(
            promoted
              ? Response.json({ data: { id: messageID, type: "user" } })
              : missingMessage(),
          );
        },
      );
      assertEquals(
        await new V2Prompt(() => client).withdraw(sessionID, messageID),
        { state: promoted ? "started" : "withdrawn" },
      );
      assertEquals(order, ["inbox", "cancel", "inbox", "history"]);
    });
  }
}

type ReceiptData = Parameters<ActionOperation["checkpoint"]>[1];

const sessionID = "opcv2-ses_root", messageID = "msg_target";
function missingMessage(id = messageID) {
  return Response.json({
    _tag: "MessageNotFoundError",
    sessionID: "ses_root",
    messageID: id,
    message: `Message not found: ${id}`,
  }, { status: 404 });
}

for (
  const [sample, expected, history] of [
    ["inbox hit", "present", false],
    ["history hit", "present", true],
    ["exact miss", "absent", true],
    ["unsupported inbox", "unsupported", true],
    ["failed inbox", "unavailable", true],
    ["failed history", "unavailable", true],
    ["generic history 404", "unavailable", true],
    ["wrong missing identity", "unavailable", true],
    ["different successful identity", "unavailable", true],
  ] as const
) {
  Deno.test(`2.240 V2 ordered exact evidence: ${sample}`, async () => {
    const reads: string[] = [];
    const signal = new AbortController().signal;
    const client = new V2Client(
      { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
      1000,
      signal,
      (input, init) => {
        assertEquals(init?.method, "GET");
        const path = new URL(String(input)).pathname;
        if (path.endsWith("/inbox")) {
          reads.push("inbox");
          if (sample === "unsupported inbox" || sample === "failed inbox") {
            return Promise.resolve(
              new Response(null, {
                status: sample === "unsupported inbox" ? 405 : 503,
              }),
            );
          }
          return Promise.resolve(Response.json({
            data: sample === "inbox hit"
              ? [{ id: messageID, type: "user" }]
              : [],
          }));
        }
        assertEquals(path, `/api/session/ses_root/message/${messageID}`);
        reads.push("history");
        if (
          sample === "history hit" || sample === "different successful identity"
        ) {
          return Promise.resolve(Response.json({
            data: {
              id: sample === "history hit" ? messageID : "msg_other",
              type: "user",
            },
          }));
        }
        if (sample === "failed history" || sample === "generic history 404") {
          return Promise.resolve(
            new Response(null, {
              status: sample === "failed history" ? 503 : 404,
            }),
          );
        }
        return Promise.resolve(missingMessage(
          sample === "wrong missing identity" ? "msg_other" : messageID,
        ));
      },
    );
    const result = await new V2Prompt(() => client).checkSubmission(
      sessionID,
      messageID,
      signal,
    );
    assertEquals(result.state, expected);
    if (result.state === "present") {
      assertEquals(result.receipt, {
        messageID,
        state: history ? "started" : "queued",
      });
    }
    assertEquals(reads, history ? ["inbox", "history"] : ["inbox"]);
  });
}

Deno.test("2.240 V2 exact observation waits for the prior mutation but does not hold the next", async () => {
  const order: string[] = [];
  const prior = Promise.withResolvers<void>(),
    reads = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    signal,
    async (input) => {
      if (String(input).endsWith("/inbox")) {
        order.push("inbox");
        reads.resolve();
        await releaseRead.promise;
        return Response.json({ data: [] });
      }
      order.push("history");
      return missingMessage();
    },
  );
  const handoff = client.sequence("ses_root", async () => {
    await prior.promise;
    order.push("prior handoff settled");
  });
  const observation = new V2Prompt(() => client).checkSubmission(
    sessionID,
    messageID,
    signal,
  );
  prior.resolve();
  await handoff;
  await reads.promise;
  try {
    await client.sequence("ses_root", () => {
      order.push("independent handoff");
      return Promise.resolve();
    });
  } finally {
    releaseRead.resolve();
  }
  assertEquals(await observation, { state: "absent" });
  assertEquals(order, [
    "prior handoff settled",
    "inbox",
    "independent handoff",
    "history",
  ]);
});

for (const race of [false, true]) {
  Deno.test(`V2 withdraw confirms inbox cancellation${race ? " versus promotion race" : ""}`, async () => {
    const sessionID = "opcv2-ses_root", messageID = "msg_target";
    const order: string[] = [];
    let queued = false, delivered = false;
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const client = new V2Client(
      { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
      1000,
      new AbortController().signal,
      (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith(`/inbox/${messageID}`) && init?.method === "DELETE") {
          order.push("cancel");
          queued = false;
          delivered = race;
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        if (path.endsWith("/inbox")) {
          order.push("inbox");
          return Promise.resolve(
            Response.json({ data: queued ? [{ id: messageID }] : [] }),
          );
        }
        if (path.endsWith(`/message/${messageID}`)) {
          order.push("message");
          return Promise.resolve(
            delivered
              ? Response.json({ data: { id: messageID, type: "user" } })
              : missingMessage(),
          );
        }
        throw new Error(`Unexpected fixture request ${path}`);
      },
    );
    const owner = new V2Prompt(() => client);
    const withdraw = Reflect.get(owner, "withdraw");
    assertEquals(typeof withdraw, "function");
    await Promise.all([
      client.sequence("ses_root", async () => {
        entered.resolve();
        await gate.promise;
        queued = true;
        order.push("dispatch");
      }),
      (async () => {
        await entered.promise;
        const stopped = withdraw.call(owner, sessionID, messageID);
        gate.resolve();
        assertEquals(await stopped, { state: race ? "started" : "withdrawn" });
      })(),
    ]);
    assertEquals(order, ["dispatch", "inbox", "cancel", "inbox", "message"]);
  });
}
function fixture(variant: string | null = "default", staleBusy = false) {
  const calls: {
      path: string;
      body: Record<string, unknown> | undefined;
      fenced: number;
    }[] = [],
    receipts: ReceiptData[] = [];
  let fence = 0,
    agent = "build",
    model = variant === null ? undefined : {
      providerID: "fake",
      id: "scripted",
      variant,
    },
    fail = "",
    busy = false,
    queued = false,
    race = false;
  const submissions: { sessionID: string; messageID: string }[] = [];
  const operation: ActionOperation = {
    signal: new AbortController().signal,
    beforeEffect() {
      fence++;
      return Promise.resolve();
    },
    checkpoint(_kind: string, receipt: ReceiptData) {
      receipts.push(receipt);
      return Promise.resolve();
    },
    progress() {},
    key: {
      key: "prompt",
      origin: "composer",
    },
  };
  const client = new V2Client(
    { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
    1000,
    new AbortController().signal,
    (input, init) => {
      const path = new URL(String(input)).pathname,
        body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ path, body, fenced: fence });
      if (path.endsWith(fail) && fail) {
        return Promise.reject(new TypeError("transport lost"));
      }
      if (init?.method === "GET") {
        if (path === "/api/session/active") {
          return Promise.resolve(Response.json({
            data: busy || race ? { ses_root: { type: "running" } } : {},
          }));
        }
        if (path.endsWith("/inbox")) {
          return Promise.resolve(
            Response.json({ data: queued ? [{ id: "msg_queued" }] : [] }),
          );
        }
        if (/\/message$/.test(path)) {
          return Promise.resolve(Response.json({ data: [], cursor: {} }));
        }
        if (path === "/api/agent") {
          return Promise.resolve(Response.json({
            data: [{
              id: "reviewer",
              model: { providerID: "fake", id: "scripted", variant: "high" },
            }],
          }));
        }
        if (path === "/api/model/default") {
          return Promise.resolve(Response.json({
            data: { providerID: "fake", id: "fallback" },
          }));
        }
        return Promise.resolve(
          Response.json({
            data: {
              id: "ses_root",
              location: { directory: "/repo" },
              time: staleBusy ? { busy: 2 } : { busy: 1, idle: 2 },
              agent,
              model,
            },
          }),
        );
      }
      if (path.endsWith("/agent")) agent = body.agent;
      if (path.endsWith("/model")) model = body.model;
      if (path.endsWith("/compact")) {
        return Promise.resolve(Response.json({
          data: {
            id: "msg_0123456789abcdefghij",
            sessionID: "ses_root",
            time: { created: 1 },
            type: "compaction",
            payload: {},
            delivery: "steer",
          },
        }));
      }
      return Promise.resolve(
        path.endsWith("/prompt")
          ? Response.json({
            data: race ? { id: body.id, delivery: body.delivery } : {},
          })
          : new Response(null, { status: 204 }),
      );
    },
  );
  const prompt = new V2Prompt(
    () => client,
    undefined,
    undefined,
    (sessionID, messageID) => {
      submissions.push({ sessionID, messageID });
      return Promise.resolve();
    },
  );
  return {
    prompt: {
      prompt(input: PromptInput, operation?: ActionOperation) {
        return prompt.prompt({
          ...input,
          messageID: input.messageID ?? ascendingID("msg"),
        }, operation);
      },
    },
    submissions,
    client,
    calls,
    receipts,
    operation,
    busy: () => busy = true,
    queued: () => queued = true,
    race: () => race = true,
    fail: (path: string) => {
      fail = path;
    },
  };
}
for (
  const [sample, delivery, backgroundStatus] of [
    ["an admitted steer backgrounds blocking work", "steer", 204],
    ["a queued send leaves blocking work alone", "queue", 204],
    ["a background failure leaves the steer admitted", "steer", 503],
  ] as const
) {
  Deno.test(`V2 ${sample}`, async () => {
    const entered = Promise.withResolvers<void>();
    const admit = Promise.withResolvers<void>();
    const calls: string[] = [];
    const diagnostics: unknown[] = [];
    let blocking = true;
    const client = new V2Client(
      { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
      1000,
      new AbortController().signal,
      async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/session/ses_root" && init?.method === "GET") {
          return Response.json({
            data: { id: "ses_root", location: { directory: "/repo" } },
          });
        }
        calls.push(`${init?.method} ${path}`);
        if (path === "/api/session/ses_root/prompt") {
          const body = JSON.parse(String(init?.body));
          entered.resolve();
          await admit.promise;
          calls.push("admitted");
          return Response.json({
            data: { id: body.id, delivery: body.delivery },
          });
        }
        if (path === "/api/session/ses_root/background" && blocking) {
          if (backgroundStatus === 204) blocking = false;
          return new Response(null, { status: backgroundStatus });
        }
        throw new Error(`Unexpected fixture request ${path}`);
      },
    );
    const result = new V2Prompt(
      () => client,
      undefined,
      undefined,
      undefined,
      undefined,
      (error) => diagnostics.push(error),
    ).prompt({
      sessionID,
      messageID,
      mode: "normal",
      delivery,
      parts: [{ kind: "text", text: "New instructions" }],
    });
    try {
      await Promise.race([entered.promise, result]);
      assertEquals(calls, ["POST /api/session/ses_root/prompt"]);
    } finally {
      admit.resolve();
      await result;
    }
    assertEquals(await result, { messageID, state: "queued", delivery });
    assertEquals(calls, [
      "POST /api/session/ses_root/prompt",
      "admitted",
      ...(delivery === "steer"
        ? ["POST /api/session/ses_root/background"]
        : []),
    ]);
    assertEquals(blocking, delivery === "queue" || backgroundStatus !== 204);
    assertEquals(diagnostics.length, backgroundStatus === 503 ? 1 : 0);
  });
}

for (
  const [label, withOperation] of [
    ["without operation", false],
    ["with active operation", true],
  ] as const
) {
  Deno.test(`V2 unresponsive /background after steer admission bounds wait and unlocks session sequence (${label})`, async () => {
    const calls: string[] = [];
    const diagnostics: unknown[] = [];
    const releaseBackground = Promise.withResolvers<void>();
    let backgroundAborted = false;
    const clientSignal = new AbortController().signal;
    const opSignal = new AbortController().signal;
    const operation: ActionOperation | undefined = withOperation
      ? {
        signal: opSignal,
        key: {
          key: "prompt",
          origin: "composer",
        },
        progress() {},
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
      }
      : undefined;
    const client = new V2Client(
      { endpoint: { url: "http://localhost:4000" }, pid: 1, version: "2.2.6" },
      50,
      clientSignal,
      (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/api/session/ses_root" && init?.method === "GET") {
          return Promise.resolve(Response.json({
            data: { id: "ses_root", location: { directory: "/repo" } },
          }));
        }
        calls.push(`${init?.method} ${path}`);
        if (path === "/api/session/ses_root/prompt") {
          const body = JSON.parse(String(init?.body));
          return Promise.resolve(Response.json({
            data: { id: body.id, delivery: body.delivery },
          }));
        }
        if (path === "/api/session/ses_root/background") {
          return new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              backgroundAborted = true;
              reject(init?.signal?.reason);
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            void releaseBackground.promise.then(() => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve(new Response(null, { status: 204 }));
            });
          });
        }
        throw new Error(`Unexpected fixture request ${path}`);
      },
    );
    assertEquals(postAdmissionBudget(client), 50);
    const prompt = new V2Prompt(
      () => client,
      undefined,
      undefined,
      undefined,
      undefined,
      (error) => diagnostics.push(error),
    );
    const work = prompt.prompt({
      sessionID,
      messageID,
      mode: "normal",
      delivery: "steer",
      parts: [{ kind: "text", text: "New instructions" }],
    }, operation);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error("steer prompt hung waiting for unresponsive /background"),
          ),
        1500,
      );
    });
    try {
      const receipt = await Promise.race([work, guard]);
      assertEquals(receipt, { messageID, state: "queued", delivery: "steer" });
      assertEquals(backgroundAborted, true);
      assertEquals(calls, [
        "POST /api/session/ses_root/prompt",
        "POST /api/session/ses_root/background",
      ]);
      assertEquals(diagnostics.length, 1);
      assertEquals(opSignal.aborted, false);
      assertEquals(clientSignal.aborted, false);
      let followUpRan = false;
      await client.sequence("ses_root", () => {
        followUpRan = true;
        return Promise.resolve();
      });
      assertEquals(followUpRan, true);
    } finally {
      clearTimeout(timer);
      releaseBackground.resolve();
      await work.catch(() => {});
      await client.join();
    }
  });
}

Deno.test("V2 idle handoff reports native queue admission when another client starts first", async () => {
  const f = fixture();
  f.race();
  const messageID = "msg_0123456789abcdefghij";
  const result = await f.prompt.prompt({
    sessionID: "opcv2-ses_root",
    messageID,
    mode: "normal",
    delivery: "idle",
    parts: [{ kind: "text", text: "Do not replay this send" }],
  }, f.operation);
  assertEquals(result, { messageID, state: "queued", delivery: "queue" });
  assertEquals(
    f.calls.filter(({ path }) => path.endsWith("/prompt")).length,
    1,
  );
});
Deno.test("V2 idle handoff rejects a selection change before any effect if another client wins", async () => {
  for (const predecessor of ["busy", "queued"] as const) {
    const f = fixture();
    f[predecessor]();
    // Addendum 4, rule 3 (D136-approved): a proven no-admission outcome is
    // returned, never thrown as a failure.
    const result = await f.prompt.prompt({
      sessionID: "opcv2-ses_root",
      mode: "normal",
      delivery: "idle",
      agent: "plan",
      parts: [{ kind: "text", text: "Do not change the active turn" }],
    }, f.operation);
    assert(result.state === "blocked");
    assertEquals(result.blocker, "selection-needs-idle");
    assertMatch(result.messageID, /^msg_/);
    assertEquals(
      f.calls.map(({ path }) => path.split("/").at(-1)),
      predecessor === "busy"
        ? ["ses_root", "inbox", "active"]
        : ["ses_root", "inbox"],
    );
    assertEquals(f.receipts, []);
  }
});
Deno.test("V2 idle handoff uses the live roster after an interrupted turn leaves a busy timestamp", async () => {
  const f = fixture("default", true);
  await f.prompt.prompt({
    sessionID: "opcv2-ses_root",
    mode: "normal",
    delivery: "idle",
    agent: "plan",
    parts: [{ kind: "text", text: "Send after the previous turn stopped" }],
  }, f.operation);
  const effects = f.calls.filter(({ body }) => body);
  assertEquals(effects.map(({ path }) => path.split("/").at(-1)), [
    "agent",
    "prompt",
  ]);
  assertEquals(effects[1].body?.delivery, undefined);
});
Deno.test("V2 prepares then separately fences changed agent/model/variant and sends exact prompt without selection fields", async () => {
  const f = fixture();
  const input = {
    sessionID: "opcv2-ses_root",
    mode: "normal" as const,
    parts: [{ kind: "text" as const, text: "  exact text\n" }],
    agent: "plan",
    model: { provider: "fake", model: "scripted" },
    variant: "high",
  };
  await f.prompt.prompt(input, f.operation);
  assertEquals(f.calls.map((c) => c.path.split("/").at(-1)), [
    "ses_root",
    "agent",
    "model",
    "prompt",
  ]);
  assertEquals(f.calls.map((c) => c.fenced), [0, 1, 2, 3]);
  assertEquals(f.submissions.length, 1);
  assertEquals(f.submissions[0].sessionID, input.sessionID);
  assertEquals(f.calls.at(-1)?.body, {
    id: f.submissions[0].messageID,
    text: "  exact text\n",
  });
  assertEquals(f.receipts.map((r) => r.kind), [
    "prompt-selection",
    "prompt-selection",
  ]);
  await f.prompt.prompt(input, f.operation);
  assertEquals(f.calls.slice(4).map((c) => c.path.split("/").at(-1)), [
    "ses_root",
    "prompt",
  ]);
  await f.prompt.prompt(
    { ...input, agent: "plan", variant: "low" },
    f.operation,
  );
  assertEquals(f.calls.slice(6).map((c) => c.path.split("/").at(-1)), [
    "ses_root",
    "model",
    "prompt",
  ]);
});
Deno.test("V2 prompt and action selections resolve the agent's model default before switching", async () => {
  for (const action of [false, true]) {
    const f = fixture();
    const input = {
      agent: "reviewer",
      model: { provider: "fake", model: "scripted" },
    };
    if (action) {
      await selectAction(
        f.client,
        {
          id: "ses_root",
          agent: "build",
          location: { directory: "/repo" },
          model: { providerID: "fake", id: "scripted", variant: "default" },
        } as NativeSession,
        input,
        f.operation,
      );
    } else {
      await f.prompt.prompt({
        ...input,
        sessionID: "opcv2-ses_root",
        mode: "normal",
        parts: [{ kind: "text", text: "applied high" }],
      }, f.operation);
    }
    assertEquals(f.calls.find((c) => c.path.endsWith("/model"))?.body, {
      model: { providerID: "fake", id: "scripted", variant: "high" },
    });
  }
});

for (
  const [label, selection, expected] of [
    [
      "variant only",
      { variant: "high", selectionEdits: ["variant"] },
      { providerID: "fake", id: "fallback", variant: "high" },
    ],
    [
      "model matching the native default",
      {
        model: { provider: "fake", model: "fallback" },
        variant: "high",
        selectionEdits: ["model", "variant"],
      },
      { providerID: "fake", id: "fallback", variant: "high" },
    ],
    [
      "variant chosen for the target agent",
      {
        agent: "reviewer",
        variant: "low",
        selectionEdits: ["agent", "variant"],
      },
      { providerID: "fake", id: "scripted", variant: "low" },
    ],
    [
      "variant matching the target agent",
      {
        agent: "reviewer",
        variant: "high",
        selectionEdits: ["agent", "variant"],
      },
      undefined,
    ],
  ] as const
) {
  Deno.test(`V2 first prompt resolves ${label}`, async () => {
    const f = fixture(null);
    await f.prompt.prompt({
      ...selection,
      sessionID,
      mode: "normal",
      parts: [{ kind: "text", text: "First message with effort" }],
    }, f.operation);
    assertEquals(
      f.calls.filter(({ fenced }) => fenced > 0).map(({ path }) =>
        path.split("/").at(-1)
      ),
      [
        ...("agent" in selection ? ["agent"] : []),
        ...(expected ? ["model"] : []),
        "prompt",
      ],
    );
    assertEquals(
      f.calls.find(({ fenced, path }) => fenced > 0 && path.endsWith("/model"))
        ?.body,
      expected && { model: expected },
    );
  });

  Deno.test(`V2 first command or skill selection resolves ${label}`, async () => {
    const f = fixture(null);
    await selectAction(
      f.client,
      {
        id: "ses_root",
        agent: "build",
        location: { directory: "/repo" },
      } as NativeSession,
      selection,
      f.operation,
    );
    assertEquals(
      f.calls.filter(({ fenced }) => fenced > 0).map(({ body }) => body),
      [
        ...("agent" in selection ? [{ agent: selection.agent }] : []),
        ...(expected ? [{ model: expected }] : []),
      ],
    );
  });
}

Deno.test("V2 first prompt without an applicable model returns a reason and diagnostic", async () => {
  const client = {
    read: () => Promise.resolve({ data: null }),
  } as unknown as V2Client;
  const signal = new AbortController().signal;
  const failure = await assertRejects(() =>
    callAction({ signal }, (operation) =>
      selectionChanges(
        client,
        {
          id: "ses_root",
          location: { directory: "/repo" },
        } as NativeSession,
        { variant: "high" },
        operation,
      ))
  );
  assert(failure && typeof failure === "object");
  assertEquals(Reflect.get(failure, "outcome"), "rejected");
  assertEquals(
    Reflect.get(failure, "text"),
    "A model is required to choose a variant.",
  );
  assert("diagnosticID" in failure && typeof failure.diagnosticID === "string");
  assertMatch(failure.diagnosticID, /^[a-f0-9-]{36}$/);
});

Deno.test("V2 first prompt without selection edits does not fetch a default model", async () => {
  const f = fixture(null);
  await f.prompt.prompt({
    sessionID,
    mode: "normal",
    parts: [{ kind: "text", text: "Keep native defaults" }],
  }, f.operation);
  assertEquals(f.calls.map(({ path }) => path.split("/").at(-1)), [
    "ses_root",
    "prompt",
  ]);
});
Deno.test("V2 fallback submits and returns ascending native-format identities", async () => {
  const f = fixture(), ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const receipt = await f.prompt.prompt({
      sessionID: "opcv2-ses_root",
      mode: "normal",
      parts: [{ kind: "text", text: "Native-compatible fallback" }],
    }, f.operation);
    const id = f.calls.at(-1)!.body!.id as string;
    assertMatch(id, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
    assertEquals(receipt, { messageID: id, state: "queued" });
    assertEquals(f.submissions.at(-1)!.messageID, id);
    ids.push(id);
  }
  assert(ids[1] > ids[0]);
  assert(ids[2] > ids[1]);
});
Deno.test("V2 successful prompt returns the exact submitted native identity", async () => {
  const f = fixture();
  const receipt: unknown = await f.prompt.prompt({
    sessionID: "opcv2-ses_root",
    messageID: "msg_123456789abcdef01234567890",
    mode: "normal",
    parts: [{ kind: "text", text: "Correlate this send" }],
  }, f.operation);
  assertEquals(receipt, {
    messageID: "msg_123456789abcdef01234567890",
    state: "queued",
  });
  assertEquals(f.submissions[0].messageID, "msg_123456789abcdef01234567890");
});
Deno.test("V2 failed preparation leaves every selection untouched; uncertain later switch is never resent", async () => {
  const f = fixture();
  await assertRejects(
    () =>
      f.prompt.prompt({
        sessionID: "opcv2-ses_root",
        mode: "normal",
        parts: [{ kind: "file", source: "path", path: "/missing-v3-fixture" }],
        agent: "plan",
      }, f.operation),
    OperationFailure,
  );
  assertEquals(f.calls.length, 1);
  assertEquals(f.receipts, []);
  f.fail("/model");
  const failure = await assertRejects(
    () =>
      f.prompt.prompt({
        sessionID: "opcv2-ses_root",
        mode: "normal",
        parts: [{ kind: "text", text: "keep draft" }],
        agent: "plan",
        model: { provider: "fake", model: "other" },
      }, f.operation),
    OperationFailure,
  );
  assertEquals(failure.outcome, "unknown");
  assertEquals(f.calls.slice(1).map((c) => c.path.split("/").at(-1)), [
    "ses_root",
    "agent",
    "agent",
    "model",
  ]);
  assertEquals(f.receipts.length, 1);
});
Deno.test("V2 prepared upload and agent mentions preserve offsets and exact bytes", async () => {
  const result = await preparePrompt([{
    kind: "text",
    text: "@file and @agent",
  }, {
    kind: "file",
    source: "upload",
    name: "recall.txt",
    mime: "text/plain",
    dataBase64: "cmVjYWxsZWQgYnl0ZXM=",
    mention: { start: 0, end: 5, text: "@file" },
  }, {
    kind: "agent",
    name: "general",
    mention: { start: 10, end: 16, text: "@agent" },
  }], "/repo");
  assertEquals(result.files?.[0], {
    uri: "data:text/plain;base64,cmVjYWxsZWQgYnl0ZXM=",
    name: "recall.txt",
    source: { type: "inline" },
    mention: { start: 0, end: 5, text: "@file" },
  });
  assertEquals(result.agents?.[0].mention, {
    start: 10,
    end: 16,
    text: "@agent",
  });
  await assertRejects(
    () =>
      preparePrompt([{ kind: "text", text: "different" }, {
        kind: "agent",
        name: "general",
        mention: { start: 0, end: 6, text: "@agent" },
      }], "/repo"),
    OperationFailure,
  );
});

Deno.test("V2 inline image payload matches OpenCode's literal tag, filename and UTF-16 mention", async () => {
  const name = "pasted-image-1.png", tag = `@${name}`;
  const mention = { start: 3, end: 3 + tag.length, text: tag };
  const result = await preparePrompt([
    { kind: "text", text: `😀 ${tag} ` },
    {
      kind: "file",
      source: "upload",
      name,
      mime: "image/png",
      dataBase64: "eA==",
      mention,
    },
  ], "/repo");
  assertEquals(result.text, `😀 ${tag} `);
  assertEquals(result.files, [{
    uri: "data:image/png;base64,eA==",
    name,
    source: { type: "inline" },
    mention,
  }]);
});

Deno.test("V2 prompt and action keep the applied variant and switch only on an explicit change (2.62)", async () => {
  const applied = { provider: "fake", model: "scripted" };
  for (
    const [variant, expected] of [
      ["high", undefined],
      ["low", { providerID: "fake", id: "scripted", variant: "low" }],
    ] as const
  ) {
    for (const action of [false, true]) {
      const f = fixture("high");
      const input = { agent: "build", model: applied, variant };
      if (action) {
        await selectAction(
          f.client,
          {
            id: "ses_root",
            agent: "build",
            location: { directory: "/repo" },
            model: { providerID: "fake", id: "scripted", variant: "high" },
          } as NativeSession,
          input,
          f.operation,
        );
      } else {
        await f.prompt.prompt({
          ...input,
          sessionID: "opcv2-ses_root",
          mode: "normal",
          parts: [{ kind: "text", text: "keep the applied variant" }],
        }, f.operation);
      }
      assertEquals(
        f.calls.find((c) => c.path.endsWith("/model"))?.body,
        expected && { model: expected },
        `${variant} ${action ? "action" : "prompt"}`,
      );
    }
  }
});

Deno.test("V2 compaction never switches the applied model or variant (2.62)", async () => {
  const f = fixture("high");
  const { sessionActions: actions } = sessionActions({
    client: () => f.client,
    observed: () => {},
    removed: () => Promise.resolve(),
  });
  await actions!.compact("opcv2-ses_root", {
    provider: "fake",
    model: "scripted",
  });
  assert(f.calls.some((c) => c.path.endsWith("/compact")));
  assertEquals(
    f.calls.filter((c) =>
      c.path.endsWith("/model") || c.path.endsWith("/agent")
    ),
    [],
  );
});

// Addendum 4: one selection resolver and a typed handoff outcome.
Deno.test("2.275: an omitted effort on the applied model queues into a busy session without a switch", async () => {
  for (const selectionEdits of [undefined, []]) {
    const f = fixture("high");
    f.busy();
    f.queued();
    const messageID = "msg_22752275227522752275";
    const result = await f.prompt.prompt({
      sessionID: "opcv2-ses_root",
      messageID,
      mode: "normal",
      delivery: "queue",
      agent: "build",
      model: { provider: "fake", model: "scripted" },
      ...(selectionEdits ? { selectionEdits } : {}),
      parts: [{ kind: "text", text: "Queue behind the reply" }],
    }, f.operation);
    assertEquals(result, { messageID, state: "queued" });
    assertEquals(f.calls.map(({ path }) => path.split("/").at(-1)), [
      "ses_root",
      "prompt",
    ]);
    assertEquals(f.calls.at(-1)?.body?.delivery, "queue");
    assertEquals(f.receipts, []);
  }
});

Deno.test("a real selection change into a busy session is returned as blocked, before any effect", async () => {
  for (const predecessor of ["busy", "queued"] as const) {
    const f = fixture();
    f[predecessor]();
    const messageID = "msg_blockedblockedblocked";
    const result = await f.prompt.prompt({
      sessionID: "opcv2-ses_root",
      messageID,
      mode: "normal",
      delivery: "queue",
      agent: "plan",
      selectionEdits: ["agent"],
      parts: [{ kind: "text", text: "Switch when quiet" }],
    }, f.operation);
    assertEquals(result, {
      state: "blocked",
      messageID,
      blocker: "selection-needs-idle",
    });
    assertEquals(f.calls.filter(({ body }) => body), []);
    assertEquals(f.receipts, []);
    // Exact origin is captured before the final scalar, independently of
    // whether this attempt is later deferred. It is not native admission.
    assertEquals(f.submissions, [{ sessionID: "opcv2-ses_root", messageID }]);
  }
});

Deno.test("explicit Default from an applied variant is a real change", async () => {
  const f = fixture("high");
  await f.prompt.prompt({
    sessionID: "opcv2-ses_root",
    mode: "normal",
    agent: "build",
    model: { provider: "fake", model: "scripted" },
    selectionEdits: ["variant"],
    parts: [{ kind: "text", text: "Back to Default" }],
  }, f.operation);
  assertEquals(f.calls.find(({ path }) => path.endsWith("/model"))?.body, {
    model: { providerID: "fake", id: "scripted" },
  });
});

Deno.test("a deliberate selection without edits keeps its rule: a given model chooses its variant", () => {
  assertEquals(
    deliberateSelection({ agent: "a", model: { provider: "p", model: "m" } }),
    {
      agent: "a",
      model: { provider: "p", model: "m" },
      selectionEdits: ["agent", "model", "variant"],
    },
  );
  assertEquals(deliberateSelection({ variant: "low" }).selectionEdits, [
    "variant",
  ]);
  const edited = { agent: "a", selectionEdits: [] as const };
  assertEquals(deliberateSelection(edited), edited);
  assertEquals(
    appliedSelection({
      id: "ses_x",
      agent: "build",
      model: { providerID: "p", id: "m", variant: "high" },
      location: { directory: "/" },
    } as NativeSession),
    { agent: "build", model: { provider: "p", model: "m" }, variant: "high" },
  );
});

Deno.test("a session without a model compares against native's own choice, so naming it is no switch", async () => {
  const reads: string[] = [];
  const client = (
    configured?: { providerID: string; id: string; variant?: string },
  ) =>
    ({
      read: (run: (api: unknown) => unknown) =>
        Promise.resolve(run({
          agent: {
            list: () => {
              reads.push("agents");
              return { data: [{ id: "build", model: configured }] };
            },
          },
          model: {
            default: () => {
              reads.push("default");
              return { data: { providerID: "fake", id: "scripted" } };
            },
          },
        })),
    }) as unknown as V2Client;
  const session = {
    id: "ses_x",
    agent: "build",
    location: { directory: "/repo" },
  } as NativeSession;
  assertEquals(await nativeApplied(client(), session), {
    agent: "build",
    model: { provider: "fake", model: "scripted" },
  });
  assertEquals(reads, ["agents", "default"]);
  assertEquals(
    await selectionChanges(client(), session, {
      agent: "build",
      model: { provider: "fake", model: "scripted" },
    }, undefined),
    {},
  );
  // The agent's configured model wins over native's default.
  assertEquals(
    await nativeApplied(
      client({ providerID: "fake2", id: "scripted", variant: "high" }),
      session,
    ),
    {
      agent: "build",
      model: { provider: "fake2", model: "scripted" },
      variant: "high",
    },
  );
  // Another model is still a switch.
  assertEquals(
    (await selectionChanges(client(), session, {
      model: { provider: "fake", model: "gpt-scripted" },
    }, undefined)).model,
    { providerID: "fake", id: "gpt-scripted" },
  );
});

Deno.test("2.345: a session without an agent runs native's default agent, so its configured model and variant are the applied ones", async () => {
  const agents = [
    { id: "helper", mode: "subagent", hidden: false },
    { id: "secret", mode: "primary", hidden: true },
    {
      id: "reviewer",
      mode: "primary",
      hidden: false,
      model: { providerID: "fake2", id: "scripted", variant: "high" },
    },
    { id: "build", mode: "primary", hidden: false },
  ];
  assertEquals(runningAgent(agents)?.id, "reviewer");
  assertEquals(runningAgent(agents, "build")?.id, "build");
  assertEquals(runningAgent(agents, "missing"), undefined);
  assertEquals(runningAgent([]), undefined);

  const reads: string[] = [];
  const client = {
    read: (run: (api: unknown) => unknown) =>
      Promise.resolve(run({
        agent: {
          list: () => {
            reads.push("agents");
            return { data: agents };
          },
        },
        model: {
          default: () => {
            reads.push("default");
            return { data: { providerID: "fake", id: "scripted" } };
          },
        },
      })),
  } as unknown as V2Client;
  const session = {
    id: "ses_x",
    location: { directory: "/repo" },
  } as NativeSession;
  assertEquals(await nativeApplied(client, session), {
    model: { provider: "fake2", model: "scripted" },
    variant: "high",
  });
  assertEquals(reads, ["agents"]);
  // An explicit Default variant is the default agent's own: no switch.
  assertEquals(
    await selectionChanges(client, session, {
      model: { provider: "fake2", model: "scripted" },
      selectionEdits: ["variant"],
    }, undefined),
    {},
  );
  // Another variant switches the default agent's model, never the
  // location's default model.
  assertEquals(
    await selectionChanges(client, session, {
      model: { provider: "fake2", model: "scripted" },
      variant: "low",
      selectionEdits: ["variant"],
    }, undefined),
    { model: { providerID: "fake2", id: "scripted", variant: "low" } },
  );
});

Deno.test("full composer payload with selectionEdits: [] never switches native session model/agent", async () => {
  const actual = {
    providerID: "openrouter",
    id: "~google/gemini-neon-latest",
  };
  const stale = { provider: "google", model: "gemini-4-neon" };
  const client = {
    read: () => {
      throw new Error("no native read expected");
    },
  } as unknown as V2Client;
  const session = {
    id: "ses_x",
    agent: "build",
    model: actual,
    location: { directory: "/repo" },
  } as NativeSession;
  assertEquals(
    await selectionChanges(client, session, {
      agent: "plan",
      model: stale,
      variant: "high",
      selectionEdits: [],
    }, undefined),
    {},
  );
  assertEquals(
    await selectionChanges(client, session, {
      agent: "build",
      model: stale,
      variant: "high",
      selectionEdits: ["model"],
    }, undefined),
    { model: { providerID: "google", id: "gemini-4-neon", variant: "high" } },
  );

  // Prompt submission and command/action submission both honor selectionEdits: [].
  const f = fixture();
  await f.prompt.prompt({
    sessionID: "opcv2-ses_root",
    mode: "normal",
    agent: "plan",
    model: stale,
    variant: "high",
    selectionEdits: [],
    parts: [{ kind: "text", text: "Keep native model" }],
  }, f.operation);
  assertEquals(
    f.calls.filter(({ path }) =>
      path.endsWith("/model") || path.endsWith("/agent")
    ),
    [],
  );

  const cmd = fixture();
  await selectAction(
    cmd.client,
    {
      id: "ses_root",
      agent: "build",
      model: actual,
      location: { directory: "/repo" },
    } as NativeSession,
    {
      agent: "plan",
      model: stale,
      variant: "high",
      selectionEdits: [],
    },
    cmd.operation,
  );
  assertEquals(
    cmd.calls.filter(({ path }) =>
      path.endsWith("/model") || path.endsWith("/agent")
    ),
    [],
  );
});

Deno.test("callAction preserves operation origin so contract prompt.send records submitted origin", async () => {
  let observed: string | undefined;
  await callAction(
    {
      signal: new AbortController().signal,
      operation: {
        intent: "intent-1",
        origin: "composer",
        beforeEffect: () => Promise.resolve(),
        checkpoint: () => Promise.resolve(),
        progress() {},
        wait: <T>({ until }: { until: Promise<T> }) => until,
      } as never,
    },
    (op) => {
      observed = op.key?.origin;
      return Promise.resolve();
    },
  );
  assertEquals(observed, "composer");
});
