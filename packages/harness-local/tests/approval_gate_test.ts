// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertThrows } from "@std/assert";
import type { HookDecision, HookInvocation, HookManifest } from "@otk/adapter";
import {
  approvalPayload,
  type ApprovalVerdict,
  approvalVerdict,
  createApprovalGate,
  createStartHooks,
  type GatedRequest,
  type HeldApproval,
  verdictReason,
} from "../mod.ts";

const manifest: HookManifest = {
  "approval.before": {
    mode: "intercept",
    decisions: ["allow", "deny", "ask"],
  },
  "tool.after": { mode: "observe", decisions: [] },
  "prompt.before": { mode: "intercept", decisions: ["modify"] },
  "session.end": { mode: "unsupported", decisions: [] },
};
const closed = { timeoutMs: 5000, onError: "fail-closed" } as const;
const open = { timeoutMs: 5000, onError: "fail-open" } as const;

/** One start whose hooks wait until the test answers them. */
function startFixture(host = true) {
  const start = new AbortController();
  const asked: HookInvocation[] = [];
  const answers: ((decision: unknown) => void)[] = [];
  const cancelled: string[] = [];
  const hooks = createStartHooks<HookInvocation, HookDecision>({
    host: host
      ? {
        invoke(invocation, _policy, signal) {
          asked.push(invocation);
          const { promise, resolve, reject } = Promise.withResolvers<
            HookDecision
          >();
          answers.push((decision) => resolve(decision as HookDecision));
          signal.addEventListener("abort", () => {
            cancelled.push(invocation.hook);
            reject(signal.reason);
          });
          return promise;
        },
      }
      : undefined,
    manifest,
    startToken: "start",
    signal: start.signal,
    refuse: (category, code) => new Error(`${category} ${code}`),
  });
  const subscribe = (...hooksAndPolicies: [string, typeof closed][]) =>
    hooks.prepare(
      hooksAndPolicies.map(([hook, policy]) => ({ hook, policy })),
    )();
  return { start, asked, answers, cancelled, hooks, subscribe };
}

/** Lets settled promises run their reactions. */
const settle = () => new Promise((resolve) => setTimeout(resolve));

Deno.test("a subscription the manifest cannot honour is refused and changes nothing", () => {
  const { hooks, subscribe } = startFixture();
  subscribe(["approval.before", closed]);
  const refused = (list: Parameters<typeof hooks.prepare>[0], code: string) =>
    assertThrows(() => hooks.prepare(list), Error, code);
  const unsupported = "unsupported hook-policy-not-supported";
  const approval = { hook: "approval.before", policy: closed };
  refused([approval, { hook: "session.end", policy: open }], unsupported);
  refused([{ hook: "harness.unknown", policy: open }], unsupported);
  refused([{ hook: "toString", policy: open }], unsupported);
  refused([{ hook: "prompt.before", policy: closed }], unsupported);
  refused([approval, approval], "invalid duplicate-hook-subscription");
  for (const timeoutMs of [0, -1, NaN]) {
    refused(
      [{ ...approval, policy: { ...closed, timeoutMs } }],
      "invalid invalid-hook-policy",
    );
  }
  hooks.prepare([
    { hook: "prompt.before", policy: open },
    { hook: "tool.after", policy: closed },
  ]);
  const signal = new AbortController().signal;
  const ask = () => hooks.ask("approval.before", { payload: {} }, signal);
  const kept = ask();
  assertEquals(kept instanceof Promise, true, "A refusal dropped the old list");
  subscribe();
  assertEquals(ask(), undefined);
  assertThrows(
    () => startFixture(false).hooks.prepare([approval]),
    Error,
    unsupported,
  );
});

Deno.test("an observed hook gets the known facts and its answer is ignored", async () => {
  const { hooks, asked, answers, subscribe } = startFixture();
  const subject = {
    turnID: undefined,
    payload: { tool: "shell", output: undefined },
  };
  hooks.observe("tool.after", subject);
  assertEquals(asked, [], "A hook was asked without a subscription");
  subscribe(["tool.after", closed]);
  hooks.observe("tool.after", subject);
  assertEquals(asked, [{
    hook: "tool.after",
    startToken: "start",
    payload: { tool: "shell" },
  }]);
  assertEquals("turnID" in asked[0], false);
  answers[0]({ action: "deny", reason: "Too late" });
  await settle();
});

const request: GatedRequest = {
  id: "request",
  kind: "approval",
  automation: "allowed",
  title: "Run",
  action: "shell",
  detail: ["ls"],
  choices: [{ id: "once" }],
};

Deno.test("an allow approves once, and never what only a human may approve", () => {
  const allow = { action: "allow", reason: "Safe" };
  const verdict = (
    decision: { readonly action: string; readonly reason?: string },
    offer = request,
  ) => approvalVerdict(offer, "once", decision);
  assertEquals(verdict(allow), {
    action: "allow",
    choiceID: "once",
    reason: "Safe",
  });
  const ask = { action: "ask" } as const;
  assertEquals(verdict({ action: "ask" }), ask);
  assertEquals(verdict({ action: "pass" }), ask);
  const guarded = [
    { ...request, automation: "human-only" },
    { ...request, kind: "unknown" },
    { ...request, kind: "question" },
  ] as const;
  for (const offer of guarded) {
    assertEquals(verdict(allow, offer), ask);
    assertEquals(verdict({ action: "deny", reason: "No" }, offer), {
      action: "deny",
      reason: "No",
    });
  }
  assertEquals(
    [
      verdictReason({ action: "allow", choiceID: "once" }),
      verdictReason({ action: "allow", choiceID: "once", reason: "Safe" }),
      verdictReason({ action: "deny", reason: "No" }),
    ],
    ["Allowed", "Allowed: Safe", "Denied: No"],
  );
});

Deno.test("the approval payload says what is asked and who may answer", () => {
  assertEquals(approvalPayload(request, { callID: "call" }), {
    requestID: "request",
    title: "Run",
    action: "shell",
    automation: "allowed",
    detail: ["ls"],
    choices: [{ id: "once" }],
    callID: "call",
  });
  const { action, detail, choices } = approvalPayload({
    id: "odd",
    kind: "unknown",
    nativeKind: "permission",
    automation: "human-only",
    title: "Permission",
    payload: { native: true },
  });
  assertEquals([action, detail, choices], ["permission", { native: true }, []]);
});

function gateFixture() {
  const fixture = startFixture();
  const gate = createApprovalGate<
    GatedRequest,
    HookInvocation,
    HookDecision
  >(fixture.hooks);
  const verdicts: ApprovalVerdict[] = [];
  const held: HeldApproval[] = [];
  const writing = Promise.withResolvers<void>();
  const hold = (id = "request", allowOnce: string | undefined = "once") =>
    gate.hold({
      request: { ...request, id },
      allowOnce,
      subject: { payload: { id } },
      carryOut(verdict, entry) {
        verdicts.push(verdict);
        held.push(entry);
        return writing.promise;
      },
    });
  const ids = () => gate.held().map(({ id }) => id);
  return { ...fixture, gate, hold, verdicts, held, ids, writing };
}

Deno.test("a request is held until its decision is carried out, and asked about once", async () => {
  const { hold, asked, answers, subscribe, verdicts, held, ids, gate } =
    gateFixture();
  assertEquals(hold(), false, "Held without a subscription");
  assertEquals([asked, ids()], [[], []]);
  subscribe(["approval.before", closed]);
  assertEquals([hold(), hold()], [true, true]);
  assertEquals([asked.length, ids()], [1, ["request"]]);
  answers[0]({ action: "allow" });
  await settle();
  assertEquals(verdicts, [{
    action: "allow",
    choiceID: "once",
    reason: undefined,
  }]);
  assertEquals(ids(), ["request"], "Released before the decision was written");
  assertEquals(gate.cancel(), [], "A decision being written was cancelled");
  held[0].end();
  assertEquals(ids(), []);
  assertEquals(hold(), false, "The same request was held twice");
  assertEquals(asked.length, 1);
});

Deno.test("without a choice that approves once an allow follows onError", async () => {
  for (const [policy, action] of [[closed, "deny"], [open, "ask"]] as const) {
    const { gate, answers, hooks } = gateFixture();
    hooks.prepare([{ hook: "approval.before", policy }])();
    const verdicts: ApprovalVerdict[] = [];
    const hold = (offer: GatedRequest) =>
      gate.hold({
        request: offer,
        allowOnce: undefined,
        subject: { payload: {} },
        carryOut: (verdict) => void verdicts.push(verdict),
      });
    hold(request);
    hold({ ...request, id: "guarded", automation: "human-only" });
    for (const answer of answers) answer({ action: "allow" });
    await settle();
    assertEquals(verdicts.map((verdict) => verdict.action), [action, "ask"]);
  }
});

Deno.test("a request that ends, or whose start stops, is never decided", async () => {
  const fixture = gateFixture();
  const { gate, hold, answers, subscribe, verdicts, cancelled, ids } = fixture;
  subscribe(["approval.before", closed]);
  hold("overtaken");
  answers.shift()!({ action: "allow" });
  assertEquals(gate.cancel().length, 1);
  await settle();
  assertEquals(verdicts, [], "An answer counted after the request had ended");
  cancelled.length = 0;
  for (const id of ["ended", "answered", "dropped", "stopped"]) hold(id);
  assertEquals(
    gate.cancel(({ id }) => id === "ended").map(({ id }) => id),
    ["ended"],
  );
  assertEquals(cancelled, ["approval.before"]);
  answers[0]({ action: "deny", reason: "Too late" });
  answers[1]({ action: "deny", reason: "In time" });
  await settle();
  assertEquals(verdicts.length, 1);
  assertEquals(fixture.held[0].signal.aborted, false);
  assertEquals(gate.drop().map(({ id }) => id), [
    "answered",
    "dropped",
    "stopped",
  ]);
  assertEquals(fixture.held[0].signal.aborted, true);
  hold("late");
  fixture.start.abort();
  await settle();
  assertEquals([verdicts.length, ids()], [1, []]);
});
