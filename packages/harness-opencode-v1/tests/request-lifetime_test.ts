// SPDX-License-Identifier: LGPL-3.0-only
import { PendingQuestions } from "../pending-questions.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { Client, NativeRequestFailure } from "../client.ts";
import { prompt } from "../prompt.ts";
import { shell } from "../shell.ts";
import { commands } from "../commands.ts";
import { files } from "../files.ts";
import { resources } from "../resources.ts";
import { questions } from "../questions.ts";
import { sessionDirectory } from "../directory.ts";
import { ReadAdmission } from "../read-admission.ts";
import { bounded } from "../../../tests/support/resources.ts";

Deno.test("V1 effects give the HTTP runtime a single-use body", async function testSingleUseEffectBody() {
  const bodies: unknown[] = [];
  const client = new Client({
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 1000,
  }, async function observeEffect(_input, options) {
    const body = options?.body;
    bodies.push({
      stream: body instanceof ReadableStream,
      text: await new Response(body).text(),
    });
    return new Response(null, { status: 204 });
  });
  const body = { instruction: "re\u00e7u" };
  const text = JSON.stringify(body);
  await client.request("/submit", {
    lane: "interactive",
    method: "POST",
    body,
  });
  await client.request("/remove", { lane: "interactive", method: "DELETE" });
  assertEquals(bodies, [
    { stream: true, text },
    { stream: true, text: "" },
  ]);
});

Deno.test("native effects do not capture read admission while their response is held", async () => {
  const held = Promise.withResolvers<Response>(),
    entered = Promise.withResolvers<void>();
  const gate = new ReadAdmission();
  const client = new Client(
    {
      url: "http://fixture",
      username: "",
      password: "",
      db: "",
      heartbeattimeout: 25,
      reconnectmax: 30,
      requestms: 1000,
    },
    (input) => {
      if (new URL(String(input)).pathname === "/effect") {
        entered.resolve();
        return held.promise;
      }
      return Promise.resolve(Response.json("independent read"));
    },
    undefined,
    (signal) => gate.acquire(signal, true, undefined, "interactive"),
  );
  const effect = client.json("/effect", {
    lane: "interactive",
    method: "POST",
  });
  try {
    await entered.promise;
    assertEquals(
      await bounded(
        "read during native effect",
        client.json("/read", { lane: "interactive" }),
        1000,
      ),
      "independent read",
    );
  } finally {
    held.resolve(Response.json("effect settled"));
    await effect;
  }
});

Deno.test("classified native effect fences before I/O and reports ambiguous abort separately from rejection", async () => {
  const calls: string[] = [];
  const context = {
    key: { clientID: "client", key: "intent", window: "window" },
    signal: new AbortController().signal,
    progress() {},
    beforeEffect() {
      calls.push("fence");
      return Promise.resolve();
    },
    checkpoint: () => Promise.resolve(),
  };
  const cfg = {
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 10,
  };
  const client = new Client(cfg, () => {
    calls.push("http");
    return Promise.reject(new DOMException("private", "AbortError"));
  });
  const failure = await assertRejects(
    () =>
      client.json("/effect", {
        lane: "interactive",
        method: "POST",
        classification: "effect",
        operation: context,
      }),
    NativeRequestFailure,
  );
  assertEquals(calls, ["fence", "http"]);
  assertEquals(failure.outcome, "unknown");
  assertEquals(failure.failure.code, "native.unknown");
  const rejected = new Client(
    cfg,
    () =>
      Promise.resolve(
        Response.json({ _tag: "SessionBusyError", message: "private SQL" }, {
          status: 409,
        }),
      ),
  );
  const error = await assertRejects(
    () =>
      rejected.json("/effect", {
        lane: "interactive",
        method: "POST",
        classification: "effect",
        operation: context,
      }),
    NativeRequestFailure,
  );
  assertEquals(error.outcome, "rejected");
  assertEquals(error.failure.code, "session.busy");
});

Deno.test("classified native reads have one injected deadline and safe backend liveness facts", async () => {
  const cfg = {
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 5,
  };
  const client = new Client(
    cfg,
    (_url, options) =>
      new Promise((_resolve, reject) =>
        options?.signal?.addEventListener(
          "abort",
          () => reject(options.signal!.reason),
          { once: true },
        )
      ),
  );
  const error = await assertRejects(
    () => client.json("/read", { lane: "interactive", classification: "read" }),
    NativeRequestFailure,
  );
  assertEquals(error.outcome, "unavailable");
  assertEquals(error.failure.code, "native.unavailable");
});

Deno.test("V1 generation abort during a response body keeps reads unavailable and effects unknown", async () => {
  for (const classification of ["read", "effect"] as const) {
    const generation = new AbortController();
    const entered = Promise.withResolvers<void>();
    let calls = 0;
    const client = new Client({
      url: "http://fixture",
      username: "",
      password: "",
      db: "",
      heartbeattimeout: 25,
      reconnectmax: 30,
      requestms: 1000,
    }, (_url, options) => {
      calls++;
      return Promise.resolve(
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("["));
              options!.signal!.addEventListener("abort", () => {
                controller.error(options!.signal!.reason);
              }, { once: true });
              entered.resolve();
            },
          }),
        ),
      );
    });
    const rejected = assertRejects(
      () =>
        client.json("/pending", {
          lane: "interactive",
          classification,
          method: classification === "read" ? "GET" : "POST",
          signal: generation.signal,
        }),
      NativeRequestFailure,
    );
    await entered.promise;
    generation.abort(new TypeError("error reading a body from connection"));
    assertEquals(
      (await rejected).outcome,
      classification === "read" ? "unavailable" : "unknown",
    );
    assertEquals(calls, 1);
  }
});

Deno.test("mutating native ports forward the context and scoped launches join actual settlement", async () => {
  let fences = 0;
  const context = {
    key: { clientID: "client", key: "intent", window: "window" },
    signal: new AbortController().signal,
    progress() {},
    beforeEffect: () => {
      fences++;
      return Promise.resolve();
    },
    checkpoint: () => Promise.resolve(),
  };
  const client = new Client({
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 5,
  }, () => Promise.resolve(new Response(null, { status: 204 })));
  const directory = {
    validate: () => Promise.resolve([]),
    cached: () => "/p",
    resolve: () => Promise.resolve("/p"),
  };
  await prompt(client, directory, () => {}).prompt({
    sessionID: "opcv1-ses_test",
    messageID: "msg_123456789abcdef01234567890",
    mode: "normal",
    parts: [{ kind: "text", text: "input" }],
  }, context);
  assertEquals(fences, 1);
  const held = Promise.withResolvers<void>();
  let received: Parameters<Parameters<typeof shell>[2]>[3]["operation"];
  let completed = false;
  const port = shell(client, directory, (_id, _operation, _path, options) => {
    received = options?.operation;
    return { admitted: held.promise, settled: held.promise };
  });
  const work = port.shell({
    sessionID: "opcv1-ses_test",
    messageID: "msg_123456789abcdef01234567890",
    command: "pwd",
    agent: "build",
  }, context).then(() => {
    completed = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  assertEquals(received, context);
  assertEquals(completed, false);
  held.resolve();
  await work;
  assertEquals(completed, true);
});

for (const mode of ["command", "shell"] as const) {
  Deno.test(`V1 ${mode} without context cannot return a receipt before native admission`, async () => {
    const launched = Promise.withResolvers<void>();
    const admitted = Promise.withResolvers<void>();
    const rejection = new Error("Native refused the launch");
    void admitted.promise.catch(() => {});
    const launch = () => {
      launched.resolve();
      return { admitted: admitted.promise, settled: Promise.resolve() };
    };
    const client = new Client({
      url: "http://fixture",
      username: "",
      password: "",
      db: "",
      heartbeattimeout: 25,
      reconnectmax: 30,
      requestms: 5,
    });
    const directory = {
      validate: () => Promise.resolve([]),
      cached: () => "/p",
      resolve: () => Promise.resolve("/p"),
    };
    const input = {
      sessionID: "opcv1-s",
      messageID: "msg_123456789abcdef01234567890",
      command: "work",
      agent: "build",
    };
    const outcome = mode === "command"
      ? commands(client, directory, launch).command({ ...input, arguments: "" })
      : shell(client, directory, launch).shell(input);
    await launched.promise;
    admitted.reject(rejection);
    await assertRejects(() => outcome, Error, rejection.message);
  });
}

Deno.test("native catalog readers propagate cancellation through directory preparation and HTTP", async () => {
  const controller = new AbortController(),
    observed: (AbortSignal | undefined | null)[] = [];
  const client = new Client({
    url: "http://fixture",
    username: "",
    password: "",
    db: "",
    heartbeattimeout: 25,
    reconnectmax: 30,
    requestms: 1000,
  }, (url, options) => {
    observed.push(options?.signal);
    return Promise.resolve(
      Response.json(
        new URL(String(url)).pathname === "/experimental/resource" ? {} : [],
      ),
    );
  });
  const directory = {
    validate: () => Promise.resolve([]),
    cached: () => "/p",
    resolve: () => Promise.resolve("/p"),
  };
  await commands(
    client,
    directory,
    () => ({ admitted: Promise.resolve(), settled: Promise.resolve() }),
  ).listCommands("opcv1-s", controller.signal);
  await files(client, directory).findFiles("opcv1-s", "", controller.signal);
  await resources(client, directory).listResources(
    "opcv1-s",
    controller.signal,
  );
  await questions(client, directory, () => undefined, new PendingQuestions(128))
    .listQuestions(
      "opcv1-s",
      controller.signal,
    );
  controller.abort();
  assertEquals(observed.length, 6);
  assertEquals(observed.map((signal) => signal?.aborted), Array(6).fill(true));
  let prepared = 0;
  const resolver = sessionDirectory(() => undefined, (_id, signal) => {
    signal?.throwIfAborted();
    prepared++;
    return Promise.resolve({ directory: "/p" });
  });
  await assertRejects(() => resolver.resolve("opcv1-s", controller.signal));
  assertEquals(prepared, 0);
});
