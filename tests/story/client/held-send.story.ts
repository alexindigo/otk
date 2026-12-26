// SPDX-License-Identifier: LGPL-3.0-only
/** Sending after a revert deletes the reverted messages for good. When OTK
 * could not save them it holds the Send and asks. The prompt stays with its
 * text through a reload, goes out only after "Send anyway", and comes back to
 * the composer when the revert it was written for is gone.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/saved-branches
 *   `revert.quota-failure-is-one-actionable-failure-and-keeps-native-history`
 *   and `revert.dismissed-background-failure-keeps-recovery-and-send-consent`:
 *   the held prompt keeps its identity across a reload, offers Send anyway,
 *   and Edit returns its text to the composer.
 * - revert/archive-ownership
 *   `revert.blocked-storage-getter-keeps-shell-and-live-history-usable`: after
 *   Restore the held prompt is refused, and its text is recovered. Blocked
 *   storage stays with the spec.
 */
import { assertEquals } from "@std/assert";
import type { OutboxItem, OutboxPrompt } from "@otk/protocol";
import { hostFailure } from "../kit/fake-host.ts";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { outcome } from "../kit/waits.ts";

Deno.test("a Send that would lose messages waits for the user", async () => {
  const s = revertPage("held");
  const { host, talk, target } = s;
  const { sessionID } = target;
  talk.exchange("only", "Only prompt", "Only reply");
  const prompts = new Map<string, OutboxPrompt>();
  const withdrawn = new Set<string>();
  const idOf = (params: unknown) => (params as { messageID: string }).messageID;
  host
    .on("savedBranches.begin", { reply: { error: hostFailure("no-copy") } })
    .on("session.outbox.enqueue", {
      reply: (call) => {
        const prompt = call.params as OutboxPrompt;
        prompts.set(prompt.messageID, prompt);
        return {
          result: {
            messageID: prompt.messageID,
            state: { phase: "admitted" },
          },
        };
      },
    })
    .on("session.outbox.consent", { reply: { result: { queued: true } } })
    .on("session.outbox.input", {
      reply: (call) => ({ result: prompts.get(idOf(call.params)) ?? null }),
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
  /** What the server's ledger says about a prompt it still holds. */
  const publish = (messageID: string, state: Partial<OutboxItem>) =>
    host.push({
      t: "session.outbox",
      sessionID,
      items: [{
        messageID,
        createdAt: 1,
        parts: prompts.get(messageID)!.parts,
        intent: "queue",
        state: { phase: "waiting", reason: "consent" },
        ...state,
      }],
    });
  const bubble = (messageID: string, text: string) =>
    s.client.actions.ledger(target).view(messageID, text);
  const run = (messageID: string, action: "sendAnyway" | "recall") =>
    s.client.actions.ledger(target).run(messageID, action);
  const revert = async () => {
    await s.ask("only");
    const confirmed = s.client.revert.confirm();
    await s.wait(() => talk.revert, "the staged revert");
    talk.publish();
    await outcome(confirmed, "the revert");
    await s.phase("failed");
  };
  const send = async (text: string) => {
    const messageID = s.composer.write(text);
    assertEquals(
      (await outcome(s.composer.send(), "the Send")).kind,
      "accepted",
    );
    await s.wait(() => prompts.has(messageID), "the prompt at OTK");
    await s.wait(() => s.composer.held().length === 0, "the receipt");
    return messageID;
  };
  const text = "replaces the reverted messages";
  let heldID = "", asked = "";

  await story("hold a Send for consent", { host, cleanup: [s.close] }, [
    step("send after a revert without a copy", async () => {
      await s.start();
      await revert();
      heldID = await send(text);
      asked = talk.boundary()!;
      publish(heldID, { recallable: true, consentBoundary: asked });
      await s.wait(
        () => bubble(heldID, text)?.actions.sendAnyway.enabled,
        "Send anyway",
      );
      assertEquals(s.typed(), "");
      assertEquals(s.count("session.outbox.consent"), 0);
      assertEquals(talk.revert?.boundaryID, "only");
    }),
    step("reload: the same prompt still asks", async () => {
      await s.reload();
      publish(heldID, { recallable: true, consentBoundary: asked });
      await s.wait(
        () => bubble(heldID, text)?.actions.sendAnyway.enabled,
        "Send anyway after the reload",
      );
      assertEquals(s.shown().filter((id) => id === heldID), [heldID]);
      assertEquals(s.count("session.outbox.enqueue"), 1);
      assertEquals(s.count("session.outbox.consent"), 0);
    }),
    step("Edit: the text is back in the composer", async () => {
      run(heldID, "recall");
      await s.wait(() => s.typed() === text, "the recalled text");
      assertEquals([...withdrawn], [heldID]);
      host.push({
        t: "session.outbox",
        sessionID,
        items: [],
        settled: [{
          messageID: heldID,
          state: { phase: "withdrawn", by: "recall" },
        }],
      });
      await s.wait(() => !s.shown().includes(heldID), "one place for it");
      assertEquals(s.count("session.outbox.consent"), 0);
    }),
    step("send it again and consent: this revert is named", async () => {
      heldID = await send(text);
      asked = talk.boundary()!;
      publish(heldID, { recallable: true, consentBoundary: asked });
      await s.wait(
        () => bubble(heldID, text)?.actions.sendAnyway.enabled,
        "Send anyway",
      );
      run(heldID, "sendAnyway");
      await s.wait(
        () => s.count("session.outbox.consent") === 1,
        "the consent",
      );
      assertEquals(host.callsTo("session.outbox.consent")[0].params, {
        sessionID,
        messageID: heldID,
        boundary: asked,
      });
    }),
    step("another client restores first: it was not sent", async () => {
      talk.restore();
      talk.publish();
      await s.wait(() => s.shown().includes("only-reply"), "the restore");
      publish(heldID, {
        recallable: true,
        state: {
          phase: "settled",
          result: "failed",
          reason: "The staged conversation is no longer active.",
        },
      });
      await s.wait(
        () => bubble(heldID, text)?.sendState === "failed",
        "the refused prompt",
      );
      const view = bubble(heldID, text)!;
      assertEquals(view.actions.sendAnyway.enabled, false);
      assertEquals(view.actions.recall.label, "Edit");
      run(heldID, "recall");
      await s.wait(() => s.typed() === text, "the recovered text");
      assertEquals(withdrawn.has(heldID), true);
    }),
  ]);
});
