// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import { OperationFailure, StoppedError } from "@otk/protocol";
import {
  awaitWithSignal,
  DigestBridge,
  shouldRetireWorkerFailure,
} from "../../../core/digest/bridge.ts";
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

test("reconcile failure during reader replacement does not spawn duplicate workers or wedge start and admission", async function testReconcileDuringReplacement() {
  const statePath = await fixture();
  const settings = cfg();
  const projectsPosted = Promise.withResolvers<void>();
  const acquiring = Promise.withResolvers<void>();
  const workers: TestWorker[] = [];

  class TestWorker {
    onmessage?: (event: { data: FromWorker }) => void;
    onerror?: (event: { message?: string; preventDefault(): void }) => void;
    readonly commands: ToWorker[] = [];
    readonly index = workers.length;
    terminated = false;
    constructor() {
      workers.push(this);
    }
    respond(value: FromWorker): void {
      queueMicrotask(() => this.onmessage?.({ data: value }));
    }
    postMessage(message: ToWorker): void {
      this.commands.push(message);
      const { run, id } = message;
      switch (message.t) {
        case "start":
          // Worker 2 opens slower than a duplicate worker 3 so if #open()
          // races, worker 3 overwrites #worker before worker 2 accepts and
          // permanently wedges #start and admission().
          setTimeout(() => {
            if (!this.terminated) this.respond({ t: "accepted", run, id });
          }, this.index === 2 ? 20 : 0);
          break;
        case "stop":
          // First replacement finishes promptly; second replacement simulates a
          // slow worker stop so #maybeReconcile's catch fires while replacing.
          setTimeout(() => {
            if (!this.terminated) this.respond({ t: "stopped", run, id });
          }, this.index === 1 ? 25 : 0);
          break;
        case "projects":
          if (this.index === 1) projectsPosted.resolve();
          else {
            this.respond({
              t: "projects",
              run,
              id,
              projects: [],
              part: 0,
              last: true,
            });
          }
          break;
        case "native.acquire":
          if (this.index === 1) acquiring.resolve();
          else this.respond({ t: "native.granted", run, id });
          break;
      }
    }
    terminate(): void {
      this.terminated = true;
    }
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
      reads: ["projects.seeds"],
    },
    managedReader: true,
    policy: { ...settings.digest, retryms: 10 },
    publish() {},
    diagnostic() {},
  });
  try {
    await digest.start();
    // Establish connection > 0 so the next worker's accepted handler runs
    // #maybeReconcile() -> this.projects(connection, signal).
    digest.readerConnecting();
    digest.readerStatus(true, true);
    await projectsPosted.promise;

    // An admission request is in flight on worker 1 alongside #maybeReconcile.
    const lifetime = new AbortController();
    const lease = digest.admission(lifetime.signal, "interactive");
    void lease.catch(() => {});
    await acquiring.promise;

    // Trigger another reader replacement while #maybeReconcile's projects()
    // request is still pending on worker 1.
    digest.readerStatus(true, true);

    const release = await Promise.race([
      lease,
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(new Error("admission() wedged after reader replacement")),
          1500,
        )
      ),
    ]);
    release();

    await Promise.race([
      digest.start(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("start() wedged after reader replacement")),
          1500,
        )
      ),
    ]);
    assertEquals(
      workers.length,
      3,
      "exactly one replacement worker must be opened per replacement",
    );
  } finally {
    try {
      await digest.stop();
    } finally {
      Object.defineProperty(globalThis, "Worker", descriptor);
    }
  }
});

test("admission and readMember abort promptly while reader replacement is joining", async function testAbortDuringReplacementStart() {
  const statePath = await fixture();
  const settings = cfg();
  const joinPrevious = Promise.withResolvers<void>();
  const workers: TestWorker[] = [];

  class TestWorker {
    onmessage?: (event: { data: FromWorker }) => void;
    readonly index = workers.length;
    constructor() {
      workers.push(this);
    }
    respond(value: FromWorker): void {
      queueMicrotask(() => this.onmessage?.({ data: value }));
    }
    postMessage(message: ToWorker): void {
      const { run, id } = message;
      if (message.t === "start") {
        this.respond({ t: "accepted", run, id });
      } else if (message.t === "stop") {
        if (this.index === 0) {
          void joinPrevious.promise.then(() => {
            this.respond({ t: "stopped", run, id });
          });
        } else this.respond({ t: "stopped", run, id });
      } else if (message.t === "native.acquire") {
        this.respond({ t: "native.granted", run, id });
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
      reads: ["projects.seeds"],
    },
    managedReader: true,
    policy: settings.digest,
    publish() {},
    diagnostic() {},
  });
  try {
    await digest.start();
    digest.readerStatus(true, true);

    const admissionCaller = new AbortController();
    const readCaller = new AbortController();
    const admissionWait = digest.admission(
      admissionCaller.signal,
      "interactive",
    );
    const readWait = digest.readMember(
      { member: "projects.seeds", input: {} },
      readCaller.signal,
    );
    void admissionWait.catch(() => {});
    void readWait.catch(() => {});

    const reason = new DOMException("Generation disconnected", "AbortError");
    admissionCaller.abort(reason);
    readCaller.abort(reason);

    // Both must reject immediately without waiting for joinPrevious to resolve.
    await Promise.race([
      Promise.all([
        assertRejects(
          () => admissionWait,
          DOMException,
          "Generation disconnected",
        ),
        assertRejects(() => readWait, DOMException, "Generation disconnected"),
      ]),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error("caller abort blocked on pending start()")),
          500,
        )
      ),
    ]);

    // Once replacement completes, new callers still work cleanly.
    joinPrevious.resolve();
    const release = await digest.admission(
      new AbortController().signal,
      "interactive",
    );
    release();
  } finally {
    joinPrevious.resolve();
    try {
      await digest.stop();
    } finally {
      Object.defineProperty(globalThis, "Worker", descriptor);
    }
  }
});

Deno.test("awaitWithSignal settles on caller abort without waiting for a stalled promise", async () => {
  const stalled = Promise.withResolvers<string>();
  const controller = new AbortController();
  const reason = new DOMException("aborted", "AbortError");
  const waiting = awaitWithSignal(stalled.promise, controller.signal);
  controller.abort(reason);
  assertEquals(await assertRejects(() => waiting, DOMException), reason);

  // Already-aborted signal rejects immediately.
  assertEquals(
    await assertRejects(
      () => awaitWithSignal(Promise.resolve("ok"), controller.signal),
      DOMException,
    ),
    reason,
  );

  // Live signal returns resolved value cleanly.
  assertEquals(
    await awaitWithSignal(
      Promise.resolve("ready"),
      new AbortController().signal,
    ),
    "ready",
  );
  stalled.resolve("late");
});

Deno.test("awaitWithSignal observes rejected work on already-aborted and post-abort signals without unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const observe = (event: PromiseRejectionEvent) => {
    unhandled.push(event.reason);
    event.preventDefault();
  };
  globalThis.addEventListener("unhandledrejection", observe);
  try {
    const aborted = new AbortController();
    const reason = new DOMException("already aborted", "AbortError");
    aborted.abort(reason);

    const immediate = Promise.reject(new Error("bridge stopped"));
    assertEquals(
      await assertRejects(
        () => awaitWithSignal(immediate, aborted.signal),
        DOMException,
      ),
      reason,
    );

    const late = Promise.withResolvers<string>();
    assertEquals(
      await assertRejects(
        () => awaitWithSignal(late.promise, aborted.signal),
        DOMException,
      ),
      reason,
    );
    late.reject(new Error("late failure"));

    const live = new AbortController();
    const postAbort = Promise.withResolvers<string>();
    const raced = awaitWithSignal(postAbort.promise, live.signal);
    live.abort(reason);
    assertEquals(await assertRejects(() => raced, DOMException), reason);
    postAbort.reject(new Error("post-abort failure"));

    await new Promise((resolve) => setTimeout(resolve, 0));
    assertEquals(unhandled, []);
  } finally {
    globalThis.removeEventListener("unhandledrejection", observe);
  }
});

Deno.test("shouldRetireWorkerFailure ignores intentional replacement and StoppedError", () => {
  assertEquals(
    shouldRetireWorkerFailure(new StoppedError("replaced"), false),
    false,
  );
  assertEquals(shouldRetireWorkerFailure(new Error("boom"), true), false);
  assertEquals(shouldRetireWorkerFailure(new Error("boom"), false), true);
});
