// SPDX-License-Identifier: LGPL-3.0-only
/** The user reverts and sends a replacement, so the earlier messages are gone
 * from the conversation. Their saved copy survives the Send and a reload, its
 * prompt can be used again, and it goes only when the user deletes it.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/saved-branches `revert.saved-branch-survives-send-and-reload`: the
 *   copy holds the replaced messages after a Send and a reload, reusing its
 *   prompt asks before it replaces a draft and keeps that draft in the copy,
 *   and a copy being deleted stays until OTK confirms. Attachments, the saved
 *   view and the rerun at the native server stay with the spec.
 * - revert/commit-authority `revert.only-native-commit-marks-replaced`: a copy
 *   counts as replaced only once the server reports the commit.
 */
import { assertEquals } from "@std/assert";
import { isReplaced, savedPromptDraft } from "@otk/client";
import type { OutboxPrompt } from "@otk/protocol";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { outcome } from "../kit/waits.ts";

Deno.test("a saved branch survives a Send and a reload", async () => {
  const s = revertPage("branch");
  const { host, talk } = s;
  const exact = "Keep this exact prompt\n  including spacing.";
  talk.exchange("first", "First prompt", "First reply");
  talk.exchange("second", exact, "Second reply");
  const reverted = ["second", "second-reply"];
  host.on("session.outbox.enqueue", {
    reply: (call) => ({
      result: {
        messageID: (call.params as OutboxPrompt).messageID,
        state: { phase: "admitted" },
      },
    }),
  });
  const deleting = host.hold("savedBranches.delete", {
    reply: (call) => talk.replies.remove(call),
  });
  const next = "a new draft to keep";
  let sentID = "", copyID = "";
  const history = () => s.client.branchHistory;
  const copies = () => history().finished(s.target);
  const openCopy = async () => {
    await s.wait(() => copies().length === 1, "the saved copy");
    history().open(copyID);
    await s.wait(() => history().state.opened === copyID, "the open copy");
    return history().state.branches[0];
  };

  await story("replace an earlier branch", { host, cleanup: [s.close] }, [
    step("revert to the second prompt", async () => {
      await s.start();
      await s.ask("second");
      const confirmed = s.client.revert.confirm();
      await s.wait(() => talk.revert, "the staged revert");
      talk.publish();
      await outcome(confirmed, "the revert");
      await s.phase("saved");
      copyID = talk.copies()[0].id;
      assertEquals(history().state.branches.map(isReplaced), [false]);
    }),
    step("send a replacement on the shorter branch", async () => {
      sentID = s.composer.write("Replacement prompt");
      assertEquals(
        (await outcome(s.composer.send(), "the Send")).kind,
        "accepted",
      );
      await s.wait(() => s.composer.held().length === 0, "the receipt");
      const [sent, ...more] = host.callsTo("session.outbox.enqueue");
      assertEquals(more, []);
      const { messageID, branchScope } = sent.params as OutboxPrompt;
      assertEquals(messageID, sentID);
      // This is what lets the server save the branch before it sends.
      assertEquals(branchScope?.boundaryID, "second");
      assertEquals(history().state.branches.map(isReplaced), [false]);
    }),
    step("the server commits: the copy is what remains", async () => {
      talk.commit(5_000);
      talk.exchange(sentID, "Replacement prompt", "Replacement reply");
      talk.publish();
      await s.wait(
        () => s.shown().includes(`${sentID}-reply`),
        "the replacement's reply",
      );
      assertEquals(s.shown(), [
        "first",
        "first-reply",
        sentID,
        `${sentID}-reply`,
      ]);
      assertEquals(s.client.revert.state.record, undefined);
      await s.wait(() => copies().some(isReplaced), "the replaced copy");
      assertEquals(copies().map(({ id }) => id), [copyID]);
    }),
    step("reload: the copy still has every replaced message", async () => {
      s.composer.write(next);
      await s.reload();
      const copy = await openCopy();
      assertEquals(isReplaced(copy), true);
      assertEquals(copy.messages.map(({ id }) => id), reverted);
      assertEquals(copy.prompts.map(({ entry }) => entry.input), [exact]);
    }),
    step("reuse its prompt: the new draft moves into the copy", async () => {
      const [{ entry }] = history().state.branches[0].prompts;
      await outcome(
        Promise.resolve(
          history().reuse(copyID, savedPromptDraft(entry), "saved prompt"),
        ),
        "the choice",
      );
      assertEquals(s.typed(), next);
      await outcome(Promise.resolve(history().choose(true)), "the reuse");
      assertEquals(s.typed(), exact);
      assertEquals(
        Object.values(talk.drafts(talk.copies()[0])).includes(next),
        true,
      );
    }),
    step("delete it: it stays until OTK confirms", async () => {
      history().delete(copyID);
      await s.wait(() => deleting.started, "the Delete at OTK");
      assertEquals(history().state.deleting, [copyID]);
      assertEquals(copies().map(({ id }) => id), [copyID]);
    }),
    step("reload before the answer: still being deleted", async () => {
      await s.reload();
      await s.wait(
        () => history().state.deleting?.includes(copyID),
        "the Delete after the reload",
      );
      assertEquals(copies().map(({ id }) => id), [copyID]);
    }),
    step("OTK answers: the one Delete removes the copy", async () => {
      deleting.release();
      await s.wait(() => copies().length === 0, "the page without the copy");
      assertEquals(history().state.deleting, []);
      assertEquals(talk.copies(), []);
      assertEquals(s.count("savedBranches.delete"), 1);
      assertEquals(s.typed(), exact);
      assertEquals(s.shown().length, 4);
      assertEquals(s.page.reports, []);
    }),
  ]);
});
