// SPDX-License-Identifier: LGPL-3.0-only
import { assert, assertEquals, assertRejects } from "@std/assert";
import {
  type AdapterCall,
  type AdapterHookHost,
  type AdapterRegistration,
  createStartScope,
  type HookCapabilityEntry,
  type HookDecision,
  type HookInvocation,
  type HookManifest,
  type HookPolicy,
  type OperationID,
  type SessionID,
  type TurnID,
} from "@otk/adapter";
import { decideHook, hookErrorDecision } from "../mod.ts";

const closed: HookPolicy = { timeoutMs: 20, onError: "fail-closed" };
const open: HookPolicy = { timeoutMs: 20, onError: "fail-open" };
const gate: HookCapabilityEntry = {
  mode: "intercept",
  decisions: ["allow", "deny"],
};
const invocation: HookInvocation = {
  hook: "approval.before",
  startToken: "start",
  payload: { title: "Run a command" },
};
const idle = new AbortController().signal;

Deno.test("onError gives the decision its manifest entry can carry out", () => {
  const observe = { mode: "observe", decisions: [] } as const;
  const context = { mode: "intercept", decisions: ["modify"] } as const;
  const absent = { mode: "unsupported", decisions: [] } as const;
  const action = (
    hook: string,
    entry: HookCapabilityEntry,
    policy: HookPolicy,
  ) => hookErrorDecision(hook, entry, policy)?.action;
  assertEquals(
    [
      action("approval.before", gate, closed),
      action("harness.custom", gate, closed),
      action("turn.stop", { ...context, decisions: ["continue"] }, closed),
      action("subagent.stop", gate, closed),
      action("turn.stop", observe, closed),
      action("tool.after", observe, closed),
      action("approval.before", gate, open),
      action("turn.stop", gate, open),
      action("model.before", context, open),
    ],
    [
      "deny",
      "deny",
      "stop",
      "stop",
      "pass",
      "pass",
      "pass",
      "pass",
      "pass",
    ],
  );
  assertEquals(
    [
      action("model.before", context, closed),
      action("session.end", absent, closed),
      action("session.end", absent, open),
    ],
    [undefined, undefined, undefined],
    "A policy the harness cannot honour was accepted",
  );
});

/** A host that gives no answer and only settles when it is told to. */
const silent: AdapterHookHost = {
  invoke: (_invocation, _policy, signal) =>
    new Promise((_resolve, reject) => {
      const give = () => reject(signal.reason);
      if (signal.aborted) return give();
      signal.addEventListener("abort", give, { once: true });
    }),
};

Deno.test("a timeout and a failure follow onError, a cancelled wait decides nothing", async () => {
  const failing: AdapterHookHost = {
    invoke: () => Promise.reject(new Error("Plugin crashed")),
  };
  const throwing: AdapterHookHost = {
    invoke() {
      throw new Error("Plugin crashed at once");
    },
  };
  const waiting = { timeoutMs: 5000 };
  for (
    const [host, wait, reason] of [
      [silent, {}, "in time"],
      [failing, waiting, "no valid decision"],
      [throwing, waiting, "no valid decision"],
    ] as const
  ) {
    const ask = (policy: HookPolicy) =>
      decideHook(host, gate, invocation, { ...policy, ...wait }, idle);
    const denied = await ask(closed);
    assert(denied?.action === "deny" && denied.reason.includes(reason));
    assertEquals(await ask(open), { action: "pass" });
  }
  assertEquals(
    await decideHook(silent, gate, invocation, closed, AbortSignal.abort()),
    undefined,
  );
  const caller = new AbortController();
  const pending = decideHook(
    silent,
    gate,
    invocation,
    { ...closed, ...waiting },
    caller.signal,
  );
  caller.abort();
  assertEquals(await pending, undefined);
});

Deno.test("an answer the manifest does not list follows onError", async () => {
  const ask = (answer: unknown, policy: HookPolicy, entry = gate) =>
    decideHook(
      { invoke: () => Promise.resolve(answer as HookDecision) },
      entry,
      invocation,
      policy,
      idle,
    );
  for (
    const answer of [
      { action: "modify", patch: {} },
      { action: "stop" },
      { action: "ask" },
      { action: "Allow" },
      { action: 1 },
      {},
      "allow",
      null,
      undefined,
    ]
  ) {
    assertEquals(await ask(answer, closed), {
      action: "deny",
      reason: "OTK gave no valid decision for approval.before",
    });
    assertEquals(await ask(answer, open), { action: "pass" });
  }
  assertEquals(await ask({ action: "pass" }, closed), { action: "pass" });
  assertEquals(await ask({ action: "allow" }, closed), { action: "allow" });
  const observe = { mode: "observe", decisions: ["deny"] } as const;
  for (const answer of [{ action: "deny", reason: "No" }, "garbage"]) {
    assertEquals(
      await ask(answer, closed, observe as unknown as typeof gate),
      { action: "pass" },
      "An observe-only hook was obeyed",
    );
  }
});

Deno.test("an answer in time is handed over unchanged", async () => {
  const decision: HookDecision = { action: "deny", reason: "Not here" };
  const seen: unknown[] = [];
  const host: AdapterHookHost = {
    invoke(...input) {
      seen.push(input.slice(0, 2));
      const signal = input[2];
      return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        setTimeout(() => resolve(decision), 10);
      });
    },
  };
  const patient = { ...closed, timeoutMs: Infinity };
  assertEquals(
    await decideHook(host, gate, invocation, patient, idle),
    decision,
  );
  assertEquals(seen, [[invocation, patient]]);
});

Deno.test("a policy the harness cannot honour never reaches OTK", async () => {
  let asked = 0;
  const host: AdapterHookHost = {
    invoke() {
      asked++;
      return Promise.resolve({ action: "pass" });
    },
  };
  await assertRejects(
    () =>
      decideHook(
        host,
        { mode: "intercept", decisions: ["modify"] },
        { ...invocation, hook: "model.before" },
        closed,
        idle,
      ),
    Error,
    "model.before cannot be asked with fail-closed",
  );
  assertEquals(asked, 0);
});

const manifest: HookManifest = { "approval.before": gate };

/**
 * A small adapter with one native question. It asks OTK only once configured,
 * and answers the harness with "native" where OTK leaves that to the user.
 */
function referenceAdapter() {
  let native!: (title: string) => Promise<string>;
  const registration: AdapterRegistration = {
    apiVersion: 1,
    kind: "hook-reference",
    displayName: "Hook reference",
    description: "Asks OTK before each native approval",
    create({ hooks, sink }) {
      const policies = new Map<string, HookPolicy>();
      const lifetime = new AbortController();
      const held = new Set<Promise<string>>();
      async function approve(title: string) {
        const hook = "approval.before";
        const policy = policies.get(hook);
        if (!hooks || !policy) return "native";
        const decision = await decideHook(
          hooks,
          gate,
          {
            hook,
            startToken: sink.startToken,
            sessionID: "session" as SessionID,
            turnID: "turn" as TurnID,
            payload: { title },
          },
          policy,
          lifetime.signal,
        );
        switch (decision?.action) {
          case undefined:
            return "abandoned";
          case "allow":
          case "deny":
            return decision.action;
          default:
            return "native";
        }
      }
      native = (title) => {
        const answer = approve(title);
        held.add(answer);
        return answer;
      };
      return {
        start: () => Promise.resolve({ capabilities: {}, hooks: manifest }),
        /** Waits for its open questions, so a hook that hangs would hang it. */
        async stop() {
          policies.clear();
          await Promise.all(held);
        },
        sessions: {
          list: () => Promise.reject(new Error("No sessions")),
          get: () => Promise.reject(new Error("No sessions")),
          messages: () => Promise.reject(new Error("No sessions")),
        },
        hooks: {
          manifest: () => Promise.resolve(manifest),
          configure(subscriptions) {
            policies.clear();
            for (const { hook, policy } of subscriptions) {
              policies.set(hook, policy);
            }
            return Promise.resolve();
          },
        },
      };
    },
  };
  return { registration, approve: (title: string) => native(title) };
}

Deno.test("a decision travels from OTK through the start scope to the harness", async () => {
  const asked: HookInvocation[] = [];
  const scope = createStartScope(() => {}, {
    hooks: {
      invoke(invocation, policy, signal) {
        asked.push(invocation);
        switch (invocation.payload.title) {
          case "safe":
            return Promise.resolve({ action: "allow" });
          case "unsafe":
            return Promise.resolve({ action: "deny", reason: "Not allowed" });
          case "unknown":
            return Promise.resolve({ action: "pass" });
          default:
            return silent.invoke(invocation, policy, signal);
        }
      },
    },
  });
  const { registration, approve } = referenceAdapter();
  const instance = registration.create({
    ...scope.channels,
    instanceID: "hooks",
    settings: {},
  });
  function begin() {
    const binding = scope.begin();
    const call: AdapterCall = {
      startToken: binding.startToken,
      signal: binding.signal,
      operationID: "operation" as OperationID,
      beforeEffect: () => Promise.resolve(),
    };
    return { binding, call };
  }
  const { binding, call } = begin();
  assertEquals((await instance.start(call)).hooks, manifest);
  assertEquals(await approve("safe"), "native");
  assertEquals(asked, [], "A hook was asked before it was configured");

  const subscribe = (policy: HookPolicy) =>
    instance.hooks!.configure!([{ hook: "approval.before", policy }], call);
  await subscribe(closed);
  const answers = [];
  for (const title of ["safe", "unsafe", "unknown", "slow"]) {
    answers.push(await approve(title));
  }
  assertEquals(answers, ["allow", "deny", "native", "deny"]);
  assertEquals(asked[0], {
    hook: "approval.before",
    startToken: binding.startToken,
    sessionID: "session" as SessionID,
    turnID: "turn" as TurnID,
    payload: { title: "safe" },
  });

  await subscribe({ ...closed, timeoutMs: 5000 });
  const open = approve("slow");
  binding.beginStop();
  await instance.stop(call);
  assertEquals(await open, "abandoned", "A stopped start left its hook open");
  binding.revoke();

  const second = begin();
  await instance.start(second.call);
  await instance.hooks!.configure!(
    [{ hook: "approval.before", policy: closed }],
    second.call,
  );
  assertEquals(await approve("safe"), "allow", "The channel was not re-bound");
  assertEquals(asked.at(-1)?.startToken, second.binding.startToken);
  second.binding.revoke();
  const count = asked.length;
  assertEquals(
    await approve("safe"),
    "abandoned",
    "A revoked start was answered",
  );
  assertEquals(asked.length, count);
});
