// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import { noteServerNotice, serverNote } from "../server-notes.ts";
import type { ServerContinuity } from "../server-continuity.ts";

Deno.test("server notes are selected from continuity and use one action and dismissal key", () => {
  const note = (continuity: ServerContinuity, local = true) =>
    serverNote({ id: "x", label: "Lab", continuity }, local);
  const offline = {
    kind: "unreachable",
    since: 12,
    outage: {
      since: 12,
      check: { kind: "waiting", nextCheckAt: 1000, waitMs: 1000, attempts: 0 },
    },
  } as const;
  assertEquals(note(offline), {
    id: "server/x",
    kind: "server",
    title: "Can't reach OTK",
    body: "Your drafts stay in this page.",
    detail: {
      kind: "reachability",
      check: offline.outage.check,
      protection: { kind: "kept", text: "Your drafts stay in this page." },
    },
    dismissAction: {
      label: "Dismiss notification",
      command: "server.dismiss-outage",
      args: { sidecarId: "x", since: 12 },
    },
    dismissalKey: "unreachable:12",
    lifetime: "sticky",
    operation: { sidecarId: "x", label: "OTK" },
    actions: [{
      label: "Check now",
      command: "server.reload",
      args: { sidecarId: "x" },
      default: true,
    }],
  });
  assertEquals(note({ kind: "away", since: 12 }), undefined);
  assertEquals(note({ kind: "unreachable", since: 12 }), undefined);
  assertEquals(note({ kind: "live" }), undefined);
  const back = note({
    kind: "live",
    outage: { since: 12, check: { kind: "back", attempts: 1 } },
  })!;
  assertEquals(back.title, "OTK is back");
  assertEquals(noteServerNotice(back), {
    kind: "reachability",
    check: { kind: "back", attempts: 1 },
    protection: { kind: "kept", text: "Your drafts stay in this page." },
  });
  assertEquals(back.dismissalKey, note(offline)?.dismissalKey);
  assertEquals(back.actions[0].label, "Reload");
  const refusal = note(
    { kind: "away", since: 12, refused: "Still offline" },
    false,
  )!;
  assertEquals(refusal.title, "Can't reach Lab");
  assertEquals(refusal.body, "Still offline");
  const update = note({ kind: "updated", reason: "assets", build: "b" });
  assertEquals(update?.title, "OTK was updated");
  assertEquals(noteServerNotice(update!), {
    kind: "update",
    reload: "advisory",
    protection: { kind: "kept", text: "Drafts are kept" },
  });
  assertEquals(
    noteServerNotice({ ...update!, detail: { kind: "reachability" } }),
    undefined,
  );
  assertEquals(
    note({ kind: "updated", reason: "protocol", protocol: 999 }, false)
      ?.dismissalKey,
    "updated:protocol:protocol-999",
  );
  const restart = { instance: "two", updated: false };
  assertEquals(note({ kind: "live", restarted: restart }), {
    id: "server/x",
    kind: "info",
    title: "OTK server restarted",
    body: "Reconnected",
    dismissalKey: "restarted:two",
    actions: [],
  });
  assertEquals(
    note({ kind: "live", restarted: restart }, false)?.title,
    "Lab restarted",
  );
  assertEquals(
    note({ kind: "live", restarted: { ...restart, updated: true } }, false)
      ?.title,
    "Lab was updated",
  );
});

Deno.test("health-only assets require reload without inventing a check or replacing the refusal", () => {
  const note = serverNote({
    id: "x",
    label: "Lab",
    continuity: {
      kind: "updated",
      reason: "attachment",
      refused: "Finish reading the attachment first.",
    },
  }, true)!;
  assertEquals(note.detail, {
    kind: "update",
    reload: "required",
    protection: {
      kind: "refused",
      text: "Finish reading the attachment first.",
    },
  });
  assertEquals(note.actions.map((action) => action.label), ["Reload"]);
  assertEquals(note.actions[0].description, undefined);
});
