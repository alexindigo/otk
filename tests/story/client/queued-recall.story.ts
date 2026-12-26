// SPDX-License-Identifier: LGPL-3.0-only
/** While a session works, the user queues two follow-ups, reloads the page,
 * types a newer draft and recalls the second queued prompt without stopping
 * the running job; then a held Send fails after the user switched sessions and
 * Edit appends the refused text to the newer draft.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - composer/send-queue `composer.recall-queued-prompt-bubble` and
 *   `composer.recall-queued-prompt-menu`: a queued prompt offers Recall,
 *   recalling it withdraws only that item without calling `session.abort`,
 *   appends its text to the open draft, removes its bubble, and leaves earlier
 *   queued items intact.
 * - composer/send-queue
 *   `composer.queued-recall-reloads-without-a-second-native-send`: reloading
 *   while queued prompts wait on OTK does not re-enqueue them, retires browser
 *   custody once receipted, and recalling after reload appends to the new
 *   draft.
 * - composer/draft-custody
 *   `composer.custody-refusal-retains-both-drafts-across-session-switch`:
 *   switching sessions while an enqueue is held and rejected keeps the other
 *   session's draft untouched, retains the newer draft on the original session,
 *   and Edit appends the refused prompt to the newer draft without resending.
 */
import { assert, assertEquals } from "@std/assert";
import type { Selection } from "@otk/client";
import type { OutboxItem, OutboxPrompt } from "@otk/protocol";
import { manualEnvironment } from "../../support/manual-environment.ts";
import { manualHistory } from "../../support/manual-history.ts";
import { clientPage } from "../kit/client-page.ts";
import { boundComposer } from "../kit/composer.ts";
import { FakeHost, hostFailure } from "../kit/fake-host.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome, until } from "../kit/waits.ts";
import { workspace } from "../kit/workspace.ts";

const first: Selection = { sidecarId: "local", sessionID: "tstv1-queue" };
const other: Selection = { sidecarId: "local", sessionID: "tstv1-other" };

Deno.test("a queued prompt is recalled into the open draft and a refused send survives session switch", async () => {
  const environment = manualEnvironment({ now: 1_000 });
  const history = manualHistory();
  const host = new FakeHost({ now: environment.now });
  const server = workspace(host, {
    directory: "/project",
    sessions: [{ id: first.sessionID }, { id: other.sessionID }],
    tasks: { task: [first.sessionID, other.sessionID] },
    opened: [first.sessionID, other.sessionID],
  });
  server.setRunning(first.sessionID, true);

  const stored = new Map<string, OutboxPrompt>();
  const withdrawn = new Set<string>();
  const idOf = (params: unknown) => (params as { messageID: string }).messageID;
  const thirdRefusal = host.hold("session.outbox.enqueue", {
    match: (params) =>
      (params as OutboxPrompt).parts.some((p) =>
        p.kind === "text" && p.text === "Refused while away"
      ),
    times: 1,
    reply: { rejected: hostFailure("prompt-refused") },
  });
  host
    .on("session.outbox.enqueue", {
      reply: (call) => {
        const prompt = call.params as OutboxPrompt;
        stored.set(prompt.messageID, prompt);
        return {
          result: {
            messageID: prompt.messageID,
            state: { phase: "admitted" },
          },
        };
      },
    })
    .on("session.outbox.input", {
      reply: (call) => ({ result: stored.get(idOf(call.params)) ?? null }),
    })
    .on("session.outbox.recall", {
      reply: (call) => {
        withdrawn.add(idOf(call.params));
        return { result: { recalled: true } };
      },
    })
    .on("session.outbox.status", {
      reply: (call) => ({
        result: withdrawn.has(idOf(call.params))
          ? {
            state: { phase: "withdrawn", by: "recall" },
            afterRecall: "story-recall",
          }
          : null,
      }),
    });

  const open = () => clientPage({ environment, host, history });
  let page = open();
  const box = boundComposer(() => page, first);
  const otherBox = boundComposer(() => page, other);

  const wait = <T>(read: () => T, awaited: string) =>
    until(read, awaited, {
      observe: () => ({
        selection: page.client.session.state.selection,
        held: box.held(),
        calls: host.calls.map(({ method, status }) => [method, status]),
      }),
      abort: () => host.violation(),
    });
  const openTarget = async (target: Selection) => {
    assert(page.client.navigation.requestOpen(target));
    await wait(() => {
      const { state } = page.client.session;
      return state.selection?.sessionID === target.sessionID &&
        state.continuity === "ready" && !state.loading;
    }, `session ${target.sessionID}`);
  };
  const connect = async (socket: number) => {
    await page.start();
    await wait(() => host.connected === socket, `welcomed socket ${socket}`);
    server.baseline();
  };
  const publishOutbox = (
    ids: readonly string[],
    settled: { messageID: string; state: OutboxItem["state"] }[] = [],
  ) =>
    host.push({
      t: "session.outbox",
      sessionID: first.sessionID,
      items: ids.map((id, index) => ({
        messageID: id,
        createdAt: index + 1,
        parts: stored.get(id)!.parts,
        intent: "queue",
        recallable: true,
        state: { phase: "waiting", reason: "current-reply" },
      })),
      ...(settled.length ? { settled } : {}),
    });
  const bubble = (id: string, text: string) =>
    page.client.actions.ledger(first).view(id, text);
  const shown = () =>
    page.client.session.state.content.messages.map(({ id }) => id);

  const queuedOne = "Keep this earlier queued follow-up.";
  const queuedTwo = "Review the deployment checklist next.";
  let idOne = "", idTwo = "", idThree = "", openDraftID = "";

  await story("queued prompt recall and refused send across switch", {
    host,
    cleanup: [() => page.close()],
  }, [
    step("queue two follow-ups while the session works", async () => {
      await connect(1);
      await openTarget(first);
      idOne = box.write(queuedOne);
      await outcome(box.send(), "first queued send");
      await wait(
        () => stored.has(idOne) && box.held().length === 0,
        "receipt 1",
      );
      idTwo = box.write(queuedTwo);
      await outcome(box.send(), "second queued send");
      await wait(
        () => stored.has(idTwo) && box.held().length === 0,
        "receipt 2",
      );
      publishOutbox([idOne, idTwo]);
      await wait(
        () =>
          bubble(idOne, queuedOne)?.actions.recall.enabled &&
          bubble(idTwo, queuedTwo)?.actions.recall.enabled,
        "both queued bubbles",
      );
      assertEquals(box.text(), "");
      assertEquals(bubble(idOne, queuedOne)?.actions.recall.label, "Recall");
      assertEquals(bubble(idTwo, queuedTwo)?.actions.recall.label, "Recall");
      assertEquals(host.callsTo("session.outbox.enqueue").length, 2);
      assertEquals(host.callsTo("session.abort").length, 0);
    }),
    step("reload: queued items stay without re-enqueuing", async () => {
      page.close();
      page = open();
      await connect(2);
      await wait(
        () =>
          page.client.session.state.selection?.sessionID === first.sessionID &&
          page.client.session.state.continuity === "ready" &&
          !page.client.session.state.loading,
        "reloaded session",
      );
      publishOutbox([idOne, idTwo]);
      await wait(
        () =>
          bubble(idOne, queuedOne)?.actions.recall.enabled &&
          bubble(idTwo, queuedTwo)?.actions.recall.enabled,
        "reloaded queued bubbles",
      );
      assertEquals(box.held(), []);
      assertEquals(host.callsTo("session.outbox.enqueue").length, 2);
      assertEquals(shown(), [idOne, idTwo]);
    }),
    step("recall the second queued prompt into an open draft", async () => {
      openDraftID = box.write("Also check the rollback.");
      page.client.actions.ledger(first).run(idTwo, "recall");
      await wait(
        () => box.text() === `Also check the rollback.\n\n${queuedTwo}`,
        "recalled text appended to open draft",
      );
      assertEquals([...withdrawn], [idTwo]);
      assertEquals(
        page.client.drafts.prompts?.draft(
          `${first.sidecarId}/${first.sessionID}`,
        )?.messageID,
        openDraftID,
        "open draft identity survives recall merge",
      );
      publishOutbox([idOne], [{
        messageID: idTwo,
        state: { phase: "withdrawn", by: "recall" },
      }]);
      await wait(() => !shown().includes(idTwo), "recalled bubble removed");
      assertEquals(shown(), [idOne]);
      assertEquals(bubble(idOne, queuedOne)?.actions.recall.enabled, true);
      assertEquals(host.callsTo("session.abort").length, 0);
      assertEquals(host.callsTo("session.outbox.enqueue").length, 2);
      box.write("");
    }),
    step(
      "refused enqueue while switched away keeps both drafts and Edit appends",
      async () => {
        idThree = box.write("Refused while away");
        const pendingSend = box.send();
        await wait(() => thirdRefusal.started, "third enqueue held at server");
        assertEquals(box.text(), "");
        box.write("Newer input");
        await openTarget(other);
        otherBox.write("Other session input");
        thirdRefusal.release();
        await outcome(pendingSend, "refused send settles");
        await drain();
        assertEquals(otherBox.text(), "Other session input");
        await openTarget(first);
        assertEquals(box.text(), "Newer input");
        await wait(
          () => bubble(idThree, "Refused while away")?.sendState === "failed",
          "failed bubble on original session",
        );
        const failedView = bubble(idThree, "Refused while away")!;
        assertEquals(failedView.actions.recall.enabled, true);
        assertEquals(failedView.actions.recall.label, "Edit");
        page.client.actions.ledger(first).run(idThree, "recall");
        await wait(
          () => box.text() === "Newer input\n\nRefused while away",
          "Edit appends refused text to newer draft",
        );
        assertEquals(shown(), [idOne]);
        assertEquals(host.callsTo("session.outbox.enqueue").length, 3);
      },
    ),
  ]);
});
