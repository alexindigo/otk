// SPDX-License-Identifier: LGPL-3.0-only
// Addendum 6 (2.277): a Send the browser holds is sealed before the wire,
// handed over again under its own identity whenever OTK is reachable, and
// ends as Not sent only for a terminal refusal in plain words.
import { assertEquals } from "@std/assert";
import type { OutboxPrompt } from "@otk/protocol";
import {
  createPromptRecords,
  durableSends,
  heldSendRequest,
  type LocalPromptRecord,
  restoredRecord,
  sealedEnvelope,
} from "../prompt-record.ts";
import {
  heldSendEvidence,
  retryDelay,
  sendFailure,
  terminalRefusal,
} from "../send-outcome.ts";
import { RequestFailure } from "../failures.ts";
import { emptyDraft } from "../drafts.ts";

const target = { sidecarId: "local", sessionID: "opcv2-ses_held" };
const content = { ...emptyDraft(), input: "Keep this exact text" };
const row = (extra: Partial<LocalPromptRecord> = {}): LocalPromptRecord => ({
  messageID: "msg_heldheldheldheldheld",
  session: "local/opcv2-ses_held",
  phase: "sending",
  content,
  ...extra,
});
const request: OutboxPrompt = {
  sessionID: target.sessionID,
  messageID: "msg_heldheldheldheldheld",
  mode: "normal",
  delivery: "idle",
  agent: "build",
  model: { provider: "p", model: "m" },
  selectionEdits: [],
  branchScope: { profile: "00000000-0000-0000-0000-000000000000" },
  parts: [{ kind: "text", text: "Keep this exact text" }],
};

Deno.test("a prompt's envelope keeps everything but its parts, which are its content", () => {
  const { parts: _, ...rest } = request;
  assertEquals(sealedEnvelope(request), rest);
  const shell = {
    kind: "shell" as const,
    sessionID: target.sessionID,
    messageID: "msg_shellshellshellshellsh",
    command: "ls",
  };
  assertEquals(sealedEnvelope(shell), shell);
  // The same request again, with the content's parts.
  assertEquals(
    heldSendRequest(target, row({ envelope: sealedEnvelope(request) })),
    request,
  );
});

Deno.test("a record kept before envelopes is rebuilt from its content, keeping the session's selection", () => {
  assertEquals(heldSendRequest(target, row({ afterRecall: "a".repeat(64) })), {
    sessionID: target.sessionID,
    messageID: "msg_heldheldheldheldheld",
    afterRecall: "a".repeat(64),
    mode: "normal",
    delivery: "queue",
    parts: [{ kind: "text", text: "Keep this exact text" }],
  });
  const input = { kind: "command" as const, command: "review", arguments: "" };
  assertEquals(heldSendRequest(target, row({ input })), {
    ...input,
    sessionID: target.sessionID,
    messageID: "msg_heldheldheldheldheld",
  });
});

Deno.test("an older version's reasonless Not sent is held again; a refusal with a reason stays", () => {
  const reasonless = row({ phase: "not-sent" });
  assertEquals(restoredRecord(reasonless), row());
  const refused = row({ phase: "not-sent", reason: "Refused" });
  assertEquals(restoredRecord(refused), refused);
});

Deno.test("the owner seals, pumps and resolves held Sends; absent is never Not sent", async () => {
  const saved: LocalPromptRecord[][] = [];
  const owner = createPromptRecords({
    save: (rows) => saved.push(rows as LocalPromptRecord[]),
    publish() {},
  });
  owner.restore([
    row(),
    row({ messageID: "msg_olderolderolderolder", legacy: true }),
  ]);
  assertEquals(owner.pending().map(({ messageID }) => messageID), [
    "msg_heldheldheldheldheld",
  ]);
  assertEquals(
    owner.seal("msg_heldheldheldheldheld", sealedEnvelope(request)),
    true,
  );
  assertEquals(saved.at(-1)?.[0].envelope, sealedEnvelope(request));
  // Absent leaves it held for the pump.
  assertEquals(
    await owner.reconcile(
      "msg_heldheldheldheldheld",
      () => Promise.resolve("absent"),
    ),
    "absent",
  );
  assertEquals(owner.get("msg_heldheldheldheldheld")?.phase, "sending");
  // An older version's attempted send never joins the pump.
  assertEquals(owner.pending().length, 1);
  // A terminal verdict ends it with its reason and drops the envelope.
  await owner.reconcile(
    "msg_heldheldheldheldheld",
    () => Promise.resolve({ notSent: "Recalled before it was sent." }),
  );
  const ended = owner.get("msg_heldheldheldheldheld") as LocalPromptRecord;
  assertEquals([ended.phase, ended.reason, ended.envelope], [
    "not-sent",
    "Recalled before it was sent.",
    undefined,
  ]);
  owner.failSend("msg_olderolderolderolder", "  ");
  assertEquals(
    (owner.get("msg_olderolderolderolder") as LocalPromptRecord).reason,
    "This message could not be prepared to send.",
  );
});

const failure = (
  code: string,
  extra: Partial<RequestFailure["failure"]> = {},
) =>
  new RequestFailure({
    code,
    retry: "new-intent",
    diagnosticID: "d",
    ...extra,
  });

Deno.test("only a structured terminal refusal ends a held Send", () => {
  assertEquals(terminalRefusal(new Error("socket closed")), undefined);
  assertEquals(terminalRefusal(failure("request.expired")), undefined);
  assertEquals(terminalRefusal(failure("request.input-required")), undefined);
  assertEquals(
    terminalRefusal(failure("native.x", { retry: "same-intent" })),
    undefined,
  );
  assertEquals(
    terminalRefusal(failure("native.x", { facts: { outcome: "unknown" } })),
    undefined,
  );
  assertEquals(
    terminalRefusal(failure("request.conflict", {
      facts: { reason: "That prompt identity already has different input." },
    })),
    "That prompt identity already has different input.",
  );
  assertEquals(terminalRefusal(failure("params")), "OTK refused this message.");
});

Deno.test("before the wire a local error ends a Send unless OTK is unreachable; after it, only a refusal", () => {
  const local = new Error("Attach report.pdf again before sending.");
  assertEquals(sendFailure(local, false, true), local.message);
  assertEquals(sendFailure(local, false, false), undefined);
  assertEquals(sendFailure(local, true, true), undefined);
  assertEquals(sendFailure(failure("request.expired"), false, true), undefined);
  assertEquals(
    sendFailure(failure("params"), true, true),
    "OTK refused this message.",
  );
  assertEquals([1, 2, 3, 6, 9].map(retryDelay), [
    1000,
    2000,
    4000,
    30000,
    30000,
  ]);
});

Deno.test("restored evidence: settled hands over, absent resumes, an unprovable older send keeps its input", () => {
  assertEquals(heldSendEvidence({ state: "settled" }, false), true);
  assertEquals(heldSendEvidence({ state: "absent" }, false), "absent");
  // An older version's attempted send is never sent again, even when native
  // shows it absent: a request in flight could still land.
  assertEquals(typeof heldSendEvidence({ state: "absent" }, true), "object");
  // One it never handed on, native does not have, is held like any other.
  assertEquals(heldSendEvidence({ state: "absent" }, true, true), "absent");
  assertEquals(heldSendEvidence({ state: "unknown" }, true, true), "absent");
  assertEquals(heldSendEvidence({ state: "settled" }, true, true), true);
  assertEquals(heldSendEvidence(undefined, false), "absent");
  assertEquals(heldSendEvidence({ state: "unknown" }, false), "absent");
  assertEquals(
    typeof heldSendEvidence({ state: "unknown" }, true) === "object",
    true,
  );
  assertEquals(heldSendEvidence({ state: "current" }, false), "current");
  assertEquals(
    heldSendEvidence({
      state: "current",
      outbox: { state: { phase: "withdrawn", by: "recall" } },
    }, false),
    { notSent: "Recalled before it was sent." },
  );
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    items,
    get length() {
      return items.size;
    },
    key: (i: number) => [...items.keys()][i] ?? null,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

Deno.test("sealed Sends outlive the tab, per message, without upload bytes", () => {
  const storage = memoryStorage();
  const durable = durableSends(storage, "otk.held:");
  const first = createPromptRecords({ save() {}, publish() {}, durable });
  const upload = {
    ...content,
    chips: [{
      id: "u",
      label: "a.png",
      part: {
        kind: "file" as const,
        source: "upload" as const,
        name: "a.png",
        mime: "image/png",
        dataBase64: "AAAA",
      },
    }],
  };
  first.restore([
    row({ content: upload }),
    row({ messageID: "msg_unsealedunsealedunse" }),
  ]);
  // Only a sealed Send is kept for other tabs.
  first.seal("msg_heldheldheldheldheld", sealedEnvelope(request));
  assertEquals([...storage.items.keys()], [
    "otk.held:msg_heldheldheldheldheld",
  ]);
  assertEquals(
    storage.items.get("otk.held:msg_heldheldheldheldheld")!.includes("AAAA"),
    false,
  );
  // A new tab holds it at once, with no checkpoint of its own to restore.
  const next = createPromptRecords({ save() {}, publish() {}, durable });
  assertEquals(next.pending().map(({ messageID }) => messageID), [
    "msg_heldheldheldheldheld",
  ]);
  // A checkpoint restored later wins on the same ID.
  next.restore([row({ content: { ...content, input: "This tab's copy" } })]);
  assertEquals(
    (next.get("msg_heldheldheldheldheld") as LocalPromptRecord).content.input,
    "This tab's copy",
  );
  // Still Sending here: the shared copy stays for any other tab.
  next.seal("msg_unrelatedunrelatedunr", sealedEnvelope(request));
  assertEquals(storage.items.has("otk.held:msg_heldheldheldheldheld"), true);
  // A receipt releases it everywhere, whichever copy won here.
  next.receipt("msg_heldheldheldheldheld");
  assertEquals(storage.items.size, 0);
});
