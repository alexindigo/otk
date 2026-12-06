// SPDX-License-Identifier: LGPL-3.0-only
// Plan decision 3: one notice per cause, dismissal stored on the cause.
import { assertEquals } from "@std/assert";
import type { Note } from "../notifications.ts";
import {
  affectedTargets,
  aggregateNotice,
  createNoticeCenter,
  NOTICE_DISMISS,
  type NoticeContribution,
  repeatCount,
  targetDiagnostics,
} from "../notice-center.ts";

const note = (session: string, body = "That session is no longer available.") =>
  ({
    id: `operation/local/${session}`,
    kind: "error",
    title: "Loading messages failed",
    body,
    sessionRef: { sidecar: "local", session },
    operation: { sidecarId: "local", sessionID: session },
    detail: { kind: "failure", value: { count: 1 } },
    actions: [{
      label: "Open session",
      command: "session.open",
      args: { sidecarId: "local", sessionID: session },
      default: true,
    }],
  }) as Note;
const contribution = (
  target: string,
  revision = "1",
  label?: string,
): NoticeContribution => ({ target, revision, label, note: note(target) });

Deno.test("affectedTargets names a few targets and counts the rest", () => {
  assertEquals(affectedTargets(["A", "B"]), "Affects 2 sessions: A, B.");
  assertEquals(
    affectedTargets(["A", "B", "C", "D", undefined]),
    "Affects 5 sessions: A, B, C and 2 more.",
  );
  assertEquals(affectedTargets([undefined, " "]), undefined);
});

Deno.test("one target keeps its own notice under the cause's identity", () => {
  const one = aggregateNotice("cause", [contribution("s1")])!;
  assertEquals(one.id, "notice/cause");
  assertEquals(one.dismissalKey, "s1@1");
  assertEquals(one.sessionRef, { sidecar: "local", session: "s1" });
  assertEquals(one.dismissAction?.command, NOTICE_DISMISS);
  assertEquals(one.dismissAction?.args, "cause");
});

Deno.test("many targets of one cause are one notice listing them", () => {
  const many = aggregateNotice("cause", [
    contribution("s1", "1", "Alpha"),
    contribution("s2", "1", "Beta"),
    contribution("s3", "1"),
  ])!;
  assertEquals(many.id, "notice/cause");
  assertEquals(many.sessionRef, undefined);
  assertEquals(many.actions.map(({ command }) => command), []);
  assertEquals(
    many.body,
    "That session is no longer available. Affects 3 sessions: Alpha, Beta and 1 more.",
  );
  assertEquals(
    (many.detail as { value: unknown }).value,
    {
      // Three targets, one failure each: the place already says "3 sessions".
      count: 1,
      target: { label: "3 sessions" },
      reason: "Affects 3 sessions: Alpha, Beta and 1 more.",
      details: undefined,
    },
  );
});

Deno.test("unnamed targets add no sentence; the place counts them", () => {
  const many = aggregateNotice("cause", [
    contribution("s1"),
    contribution("s2"),
  ])!;
  assertEquals(many.body, "That session is no longer available.");
  assertEquals((many.detail as { value: unknown }).value, {
    count: 1,
    target: { label: "2 sessions" },
    reason: "",
    details: undefined,
  });
});

Deno.test("acknowledged contributions say nothing", () => {
  assertEquals(
    aggregateNotice("cause", [{ ...contribution("s1"), acknowledged: true }]),
    undefined,
  );
});

function center() {
  const delivered: Array<[string, Note | undefined]> = [];
  const value = createNoticeCenter({
    deliver: (cause, note) => delivered.push([cause, note]),
  });
  return { center: value, delivered, last: () => delivered.at(-1)?.[1] };
}

Deno.test("a storm of one cause is one notice; it ends with its last target", () => {
  const t = center();
  const retire = [];
  for (let n = 0; n < 1558; n++) {
    retire.push(t.center.raise("read", contribution(`s${n}`)));
  }
  assertEquals(
    new Set(t.delivered.map(([, note]) => note?.id)),
    new Set([
      "notice/read",
    ]),
  );
  assertEquals(
    (t.last()?.detail as { value: { target: unknown } }).value.target,
    { label: "1558 sessions" },
  );
  for (const end of retire) end();
  assertEquals(t.last(), undefined);
});

Deno.test("dismissal acknowledges every shown revision on its owner", () => {
  const t = center();
  const acknowledged: string[] = [];
  for (const id of ["s1", "s2"]) {
    t.center.raise("read", {
      ...contribution(id),
      acknowledge: () => acknowledged.push(id),
    });
  }
  t.center.dismiss("read");
  assertEquals(acknowledged, ["s1", "s2"]);
  assertEquals(t.last(), undefined);
  // The same revision raised again (a retry, a second publisher) stays quiet.
  t.center.raise("read", contribution("s1"));
  assertEquals(t.last(), undefined);
  // A new revision of the cause is new: it alerts again.
  t.center.raise("read", contribution("s1", "2"));
  assertEquals(t.last()?.dismissalKey, "s1@2");
});

Deno.test("an owner's restored acknowledgement suppresses the notice", () => {
  const t = center();
  t.center.raise("read", { ...contribution("s1"), acknowledged: true });
  assertEquals(t.last(), undefined);
});

Deno.test("a stale retirement does not retire a newer contribution", () => {
  const t = center();
  const first = t.center.raise("read", contribution("s1", "1"));
  t.center.raise("read", contribution("s1", "2"));
  first();
  assertEquals(t.last()?.dismissalKey, "s1@2");
});

Deno.test("update revises or retires contributions and republishes", () => {
  const t = center();
  t.center.raise("read", contribution("s1"));
  t.center.raise("read", contribution("s2"));
  t.center.update((c) =>
    c.target === "s1" ? undefined : { ...c, label: "Renamed" }
  );
  assertEquals(t.last()?.dismissalKey, "s2@1");
  t.center.update(() => undefined);
  assertEquals(t.last(), undefined);
});

const diagnosed = (target: string, id: string, label?: string) => ({
  ...contribution(target, "1", label),
  note: {
    ...note(target),
    detail: {
      kind: "failure",
      value: { count: 1, value: { diagnosticID: id } },
    },
  } as Note,
});

Deno.test("repeatCount shows only repeats beyond one per target", () => {
  assertEquals(repeatCount([1, 1, 1]), 1);
  assertEquals(repeatCount([1]), 1);
  assertEquals(repeatCount([2, 1, 1]), 4);
  assertEquals(repeatCount([3]), 3);
});

Deno.test("Details lists each target's diagnostic ID, names first", () => {
  assertEquals(
    targetDiagnostics([
      diagnosed(JSON.stringify(["local", "ses_a"]), "d-a", "Alpha"),
      diagnosed(JSON.stringify(["local", "ses_b"]), "d-b"),
    ]),
    "Diagnostic IDs: Alpha: d-a; ses_b: d-b.",
  );
  assertEquals(targetDiagnostics([contribution("s1")]), undefined);
  const many = Array.from(
    { length: 12 },
    (_, n) => diagnosed(`s${n}`, `d${n}`),
  );
  assertEquals(targetDiagnostics(many)?.endsWith("; and 2 more."), true);
});

Deno.test("the owner's reason agrees with the number of targets", () => {
  const plural = (count: number) => count === 1 ? "That one." : "Those.";
  const many = aggregateNotice("cause", [
    { ...diagnosed("s1", "d1"), reason: plural },
    { ...diagnosed("s2", "d2"), reason: plural },
  ])!;
  assertEquals(many.body, "Those.");
  const value = (many.detail as { value: Record<string, unknown> }).value;
  assertEquals(value.reason, "Those.");
  assertEquals(value.details, "Diagnostic IDs: s1: d1; s2: d2.");
});

Deno.test("a new revision at a target is a repeat; the same one is not", () => {
  const t = center();
  t.center.raise("read", contribution("s1", "1"));
  t.center.raise("read", contribution("s1", "1"));
  const count = () =>
    (t.last()?.detail as { value: { count: number } }).value.count;
  assertEquals(count(), 1);
  t.center.raise("read", contribution("s1", "2"));
  assertEquals(count(), 2);
});
