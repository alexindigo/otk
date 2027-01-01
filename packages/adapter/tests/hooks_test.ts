// SPDX-License-Identifier: LGPL-3.0-only
import {
  AdapterError,
  type AdapterHookHost,
  createStartScope,
  type HookDecision,
  type HookInvocation,
  type HookPolicy,
} from "../mod.ts";

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const patient: HookPolicy = { timeoutMs: 5000, onError: "fail-closed" };
const idle = new AbortController().signal;

function invocation(startToken: string): HookInvocation {
  return { hook: "tool.before", startToken, payload: { tool: "shell" } };
}

/** A scope whose host answers only when the test does, and ignores signals. */
function openScope() {
  const asked: {
    readonly input: Parameters<AdapterHookHost["invoke"]>;
    readonly answer: PromiseWithResolvers<HookDecision>;
  }[] = [];
  const scope = createStartScope(() => {}, {
    hooks: {
      invoke(...input) {
        const answer = Promise.withResolvers<HookDecision>();
        asked.push({ input, answer });
        return answer.promise;
      },
    },
  });
  const { hooks } = scope.channels;
  expect(hooks, "The scope offers no hook channel");
  return { scope, hooks, asked };
}

/** The error of a hook that got no answer; every one had no effect. */
async function unanswered(work: Promise<unknown>): Promise<AdapterError> {
  const error = await work.then(
    () => new Error("The hook was answered"),
    (error: unknown) => error,
  );
  expect(
    error instanceof AdapterError && error.effect === "none",
    `Expected an adapter error without effect, got ${error}`,
  );
  return error;
}

Deno.test("the hook channel forwards every argument and returns the decision", async () => {
  const { scope, hooks, asked } = openScope();
  const { startToken } = scope.begin();
  const question = invocation(startToken);
  const pending = hooks.invoke(question, patient, idle);
  const [{ input, answer }] = asked;
  expect(
    input[0] === question && input[1] === patient && !input[2].aborted,
    "The host did not get what the adapter asked",
  );
  const decision: HookDecision = { action: "deny", reason: "Not now" };
  answer.resolve(decision);
  expect(await pending === decision, "The decision did not come back");
  expect(!input[2].aborted, "An answered hook was cancelled");
});

Deno.test("a policy may wait longer than a timer can", async () => {
  const { scope, hooks, asked } = openScope();
  const { startToken } = scope.begin();
  const work = hooks.invoke(
    invocation(startToken),
    { ...patient, timeoutMs: Infinity },
    idle,
  );
  setTimeout(() => asked[0].answer.resolve({ action: "allow" }), 10);
  expect((await work).action === "allow", "The hook ended at once");
});

Deno.test("an open hook settles on stop, revocation, cancel and deadline, whatever its host does", async () => {
  const caller = new AbortController();
  const cases = [
    ["stop", "hook-channel-closed", patient, idle],
    ["revoke", "hook-channel-closed", patient, idle],
    ["cancel", "hook-cancelled", patient, caller.signal],
    ["deadline", "hook-timeout", { ...patient, timeoutMs: 5 }, idle],
  ] as const;
  for (const [end, code, policy, signal] of cases) {
    const { scope, hooks, asked } = openScope();
    const start = scope.begin();
    const work = hooks.invoke(invocation(start.startToken), policy, signal);
    const [{ input, answer }] = asked;
    // An answer that arrives together with the end is too late.
    if (end === "revoke") answer.resolve({ action: "allow" });
    if (end === "stop") start.beginStop();
    if (end === "revoke") start.revoke();
    if (end === "cancel") caller.abort();
    const error = await unanswered(work);
    expect(error.code === code, `${end} gave ${error.code}`);
    expect(input[2].aborted, `${end} did not tell the host to give up`);
    answer.reject(new Error("Nobody waits for this any more"));
    start.revoke();
  }
});

Deno.test("a stopped, revoked, stale or never started channel does not ask the host", async () => {
  const { scope, hooks, asked } = openScope();
  const count = () => asked.length;
  const ask = (token: string, signal = idle) =>
    unanswered(hooks.invoke(invocation(token), patient, signal));
  await ask("");
  await ask("never");
  const first = scope.begin();
  await ask(first.startToken, AbortSignal.abort());
  first.beginStop();
  await ask(first.startToken);
  first.revoke("over");
  expect(
    (await ask(first.startToken)).category === "aborted",
    "A revoked start was not reported as aborted",
  );
  const second = scope.begin();
  await ask(first.startToken);
  expect(count() === 0, "The host was asked for a start that ended");
  const current = hooks.invoke(
    invocation(second.startToken),
    patient,
    idle,
  );
  expect(count() === 1, "The channel was not bound to the new start");
  asked[0].answer.resolve({ action: "pass" });
  expect((await current).action === "pass", "The new start got no decision");
});

Deno.test("a host that fails is reported with its cause", async () => {
  const cause = new Error("Plugin crashed");
  const hosts: AdapterHookHost[] = [
    { invoke: () => Promise.reject(cause) },
    {
      invoke() {
        throw cause;
      },
    },
  ];
  for (const host of hosts) {
    const scope = createStartScope(() => {}, { hooks: host });
    const { startToken } = scope.begin();
    const error = await unanswered(
      scope.channels.hooks!.invoke(invocation(startToken), patient, idle),
    );
    expect(
      error.code === "hook-host-failed" && error.cause === cause,
      `The failure was reported as ${error.code}`,
    );
  }
});

Deno.test("without a hook host adapters get no hook channel", () => {
  const { channels, sink } = createStartScope(() => {});
  expect(
    channels.hooks === undefined && channels.sink === sink,
    "A channel that nobody answers was offered",
  );
});
