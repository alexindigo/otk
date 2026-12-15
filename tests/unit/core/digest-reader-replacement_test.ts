// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { OperationFailure } from "@otk/protocol";
import { DigestBridge } from "../../../core/digest/bridge.ts";
import type { FromWorker, ToWorker } from "../../../core/digest/protocol.ts";
import { cfg, fixture } from "./support.ts";
import { test } from "../../support/resources.ts";

test("managed reader replacement falls back for reads and requeues admission", async function testManagedReplacement() {
  const statePath = await fixture();
  const settings = cfg();
  const reading = Promise.withResolvers<void>();
  const acquiring = Promise.withResolvers<void>();
  const joinPrevious = Promise.withResolvers<void>();
  const dirtyPosted = Promise.withResolvers<
    Extract<ToWorker, { t: "dirty" }>
  >();
  const commands: ToWorker[][] = [];
  const failurePosted = Promise.withResolvers<
    Extract<ToWorker, { t: "read" }>
  >();
  const cancelPosted = Promise.withResolvers<void>();
  const workers: TestWorker[] = [];

  class TestWorker {
    onmessage?: (event: { data: FromWorker }) => void;
    readonly commands: ToWorker[] = [];
    readonly initial = workers.length === 0;
    #reads = 0;
    constructor() {
      workers.push(this);
      commands.push(this.commands);
    }
    respond(value: FromWorker): void {
      queueMicrotask(() => this.onmessage?.({ data: value }));
    }
    postMessage(message: ToWorker): void {
      this.commands.push(message);
      const { run, id } = message;
      switch (message.t) {
        case "start":
          this.respond({ t: "accepted", run, id });
          break;
        case "stop":
          if (this.initial) {
            void joinPrevious.promise.then(() => {
              this.respond({ t: "stopped", run, id });
            });
          } else this.respond({ t: "stopped", run, id });
          break;
        case "dirty":
          if (!this.initial) dirtyPosted.resolve(message);
          this.respond({ t: "accepted", run, id });
          break;
        case "native.acquire":
          if (this.initial) acquiring.resolve();
          else this.respond({ t: "native.granted", run, id });
          break;
        case "read":
          if (this.initial) reading.resolve();
          else if (++this.#reads === 1) failurePosted.resolve(message);
          else cancelPosted.resolve();
          break;
      }
    }
    terminate(): void {}
  }

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
  Object.defineProperty(globalThis, "Worker", {
    ...descriptor,
    value: TestWorker,
  });
  const digest = new DigestBridge({
    statePath,
    provider: "fixture",
    native: settings,
    background: {
      setup: () => Promise.resolve({ setup: settings }),
      reads: ["history.entry"],
    },
    managedReader: true,
    policy: settings.digest,
    publish() {},
  });
  try {
    await digest.start();
    const lifetime = new AbortController();
    const read = { member: "history.entry", input: {} };
    const pending = digest.readMember(read, lifetime.signal);
    const lease = digest.admission(lifetime.signal, "interactive");
    void pending.catch(() => {});
    void lease.catch(() => {});
    await Promise.all([reading.promise, acquiring.promise]);
    digest.attention("retained-session");
    digest.readerStatus(true, true);
    assertEquals(await pending, { served: false });
    // Give the already scheduled dirty flush its turn while the retired
    // worker is still joining. Neither a send nor an uncaught error is valid.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assertEquals(commands[0].some(({ t }) => t === "dirty"), false);
    joinPrevious.resolve();
    const release = await lease;
    release();
    const { sessions } = await dirtyPosted.promise;
    assertEquals(sessions.map(({ sessionID }) => sessionID), [
      "retained-session",
    ]);
    assertEquals(
      commands.map((items) =>
        items.filter(({ t }) => t === "native.release").length
      ),
      [0, 1],
    );
    assertEquals(lifetime.signal.aborted, false);

    const failing = digest.readMember(read, lifetime.signal);
    const { run, id } = await failurePosted.promise;
    workers[1].respond({
      t: "read.failure",
      run,
      id,
      outcome: "unavailable",
      failure: {
        code: "native.unavailable",
        retry: "same-intent",
        diagnosticID: "worker-failure",
      },
    });
    const failure = await assertRejects(() => failing, OperationFailure);
    assertEquals(failure.diagnosticID, "worker-failure");

    const caller = new AbortController();
    const aborting = digest.readMember(read, caller.signal);
    await cancelPosted.promise;
    const reason = new DOMException("Caller cancelled", "AbortError");
    caller.abort(reason);
    assertEquals(await assertRejects(() => aborting, DOMException), reason);
    assert(commands[1].some(({ t }) => t === "read.cancel"));
  } finally {
    joinPrevious.resolve();
    try {
      await digest.stop();
    } finally {
      Object.defineProperty(globalThis, "Worker", descriptor);
    }
  }
});
