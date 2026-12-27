// SPDX-License-Identifier: LGPL-3.0-only
/** Another client reverts, commits and writes in the same session while the
 * user has a draft typed. The page follows the server and never touches the
 * draft. A revert the server refuses changes nothing and can be retried.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/identity-flow
 *   `revert.external-stage-dismissal-and-native-commit-retirement`: a revert
 *   staged elsewhere appears, its dismissal survives a reload, and a commit
 *   elsewhere retires it.
 * - revert/journeys `revert.pending-error-owned-feedback-retry`: a refused
 *   revert is one report with the server's failure, leaves no staged revert,
 *   and works when tried again. The toast stays with the spec.
 */
import { assertEquals } from "@std/assert";
import { isReplaced } from "@otk/client";
import { hostFailure } from "../kit/fake-host.ts";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { outcome } from "../kit/waits.ts";

Deno.test("another client's revert never touches the user's draft", async () => {
  const s = revertPage("elsewhere");
  const { host, talk } = s;
  talk.exchange("first", "First prompt", "First reply");
  talk.exchange("second", "Second prompt", "Second reply");
  const draft = "typed while others work";
  let refuse = true;
  host
    .on("session.revert", {
      reply: (call) =>
        refuse ? { error: hostFailure("busy") } : talk.replies.revert(call),
    })
    .on("session.restore", {
      reply: (call) =>
        refuse ? { error: hostFailure("busy") } : talk.replies.restore(call),
    });
  const revert = () => s.client.revert.state;
  const reviewed = () => revert().messages?.map(({ id }) => id);

  await story("share a session", { host, cleanup: [s.close] }, [
    step("another client reverts", async () => {
      await s.start();
      s.composer.write(draft);
      talk.stage("second");
      talk.publish();
      await s.phase("saved");
      assertEquals(revert().record?.boundaryID, "second");
      assertEquals(s.shown(), ["first", "first-reply"]);
      assertEquals(s.typed(), draft);
      assertEquals(talk.copies().length, 1);
    }),
    step("dismiss it and reload: still reverted and dismissed", async () => {
      s.client.revert.dismiss();
      await s.reload();
      await s.phase("saved");
      assertEquals(revert().dismissed, true);
      assertEquals(revert().record?.boundaryID, "second");
      assertEquals(s.typed(), draft);
    }),
    step("another client sends: the revert is final", async () => {
      talk.commit(5_000);
      talk.exchange("theirs", "Their prompt", "Their reply");
      talk.publish();
      await s.wait(() => s.shown().includes("theirs"), "their prompt");
      assertEquals(revert().record, undefined);
      const copies = () => s.client.branchHistory.finished(s.target);
      await s.wait(() => copies().some(isReplaced), "the replaced copy");
      assertEquals(copies()[0].boundary, "second");
      assertEquals(s.typed(), draft);
    }),
    step("a new message during the review asks again", async () => {
      await s.ask("theirs");
      talk.exchange("late", "Late prompt", "Late reply");
      talk.publish();
      await s.wait(() => s.shown().includes("late"), "the late prompt");
      await outcome(s.client.revert.confirm(), "the second review");
      assertEquals(revert().phase, "confirming");
      assertEquals(reviewed(), [
        "theirs",
        "theirs-reply",
        "late",
        "late-reply",
      ]);
      assertEquals(s.count("session.revert"), 0);
    }),
    step("the server refuses: nothing changed, one report", async () => {
      const before = s.shown();
      await outcome(s.client.revert.confirm(), "the refused revert");
      assertEquals(revert().phase, "failed");
      assertEquals(revert().failure?.diagnosticID, "story-busy");
      assertEquals(revert().record, undefined);
      assertEquals(s.shown(), before);
      assertEquals(s.typed(), draft);
      assertEquals(s.page.reports.length, 1);
    }),
    step("retry: the same revert goes through", async () => {
      refuse = false;
      const retried = s.client.revert.retry();
      await s.wait(() => talk.revert, "the staged revert");
      talk.publish();
      await outcome(retried, "the retried revert");
      await s.phase("saved");
      assertEquals(
        host.callsTo("session.revert").map(({ params }) => params),
        [1, 2].map(() => ({
          sessionID: s.target.sessionID,
          messageID: "theirs",
        })),
      );
      assertEquals(revert().record?.boundaryID, "theirs");
      assertEquals(s.typed(), "Their prompt");
    }),
    step("a refused Restore leaves the revert and the text", async () => {
      refuse = true;
      await outcome(s.client.revert.restore(), "the refused restore");
      assertEquals(revert().phase, "failed");
      assertEquals(revert().record?.boundaryID, "theirs");
      assertEquals(s.shown(), ["first", "first-reply"]);
      assertEquals(s.typed(), "Their prompt");
      assertEquals(s.page.reports.length, 2);
    }),
    step("another client restores: the page shows it whole", async () => {
      talk.restore();
      talk.publish();
      await s.wait(() => s.shown().includes("late"), "the whole session");
      assertEquals(revert().record, undefined);
      assertEquals(s.typed(), "Their prompt");
      await s.wait(
        () => talk.copies().every(({ pending }) => !pending),
        "the settled copies",
      );
      // Restored, not replaced: only the committed revert counts as that.
      assertEquals(
        talk.copies().filter((copy) => copy.committedAt !== undefined)
          .map(({ boundary }) => boundary),
        ["second"],
      );
    }),
  ]);
});
