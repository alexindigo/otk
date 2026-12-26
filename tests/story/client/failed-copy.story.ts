// SPDX-License-Identifier: LGPL-3.0-only
/** OTK cannot save a copy of the reverted messages. The user restores, retries
 * the copy, and once decides to go on without one.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/saved-branches
 *   `revert.restore-copy-failure-offers-retry-and-explicit-unsaved-choice`:
 *   Restore works without a copy and keeps the typed text; the copy's Retry
 *   and "Keep without a saved copy" stay on offer until one of them succeeds.
 * - revert/saved-branches
 *   `revert.dismissed-background-failure-keeps-recovery-and-send-consent`: a
 *   dismissed revert keeps that offer, and keeping without a copy leaves the
 *   revert staged. Its Send is in held-send.story.ts.
 * - revert/review-flow `revert.review-flow`: a deleted copy leaves the revert
 *   staged and is not saved again by itself.
 */
import { assertEquals } from "@std/assert";
import { hostFailure } from "../kit/fake-host.ts";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome } from "../kit/waits.ts";

Deno.test("a failed copy never costs the user text or messages", async () => {
  const s = revertPage("failed");
  const { host, talk } = s;
  talk.exchange("only", "Only prompt", "Only reply");
  const whole = ["only", "only-reply"];
  const before = "typed before the revert";
  const edited = "typed after the revert";
  const later = "typed after Restore";
  let broken = true;
  host.on("savedBranches.begin", {
    reply: (call) =>
      broken ? { error: hostFailure("no-copy") } : talk.replies.begin(call),
  });
  const history = () => s.client.branchHistory;
  const recovery = () => history().state.recovery;
  const revert = async () => {
    await s.ask("only");
    const confirmed = s.client.revert.confirm();
    await s.wait(() => talk.revert, "the staged revert");
    talk.publish();
    await outcome(confirmed, "the revert");
  };
  const restore = async () => {
    const restored = s.client.revert.restore();
    await s.wait(() => !talk.revert, "the cleared revert");
    talk.publish();
    await outcome(restored, "the restore");
    assertEquals(s.shown(), whole);
  };
  const retry = () =>
    outcome(
      history().retryCopy().then(() => "saved", () => "failed"),
      "the retried copy",
    );

  await story("copies that fail", { host, cleanup: [s.close] }, [
    step("revert: the failed copy is shown with the revert", async () => {
      await s.start();
      s.composer.write(before);
      await revert();
      await s.phase("failed");
      assertEquals(recovery(), { boundaryID: "only", restored: false });
      assertEquals(s.page.reports.length, 1);
      assertEquals(s.typed(), "Only prompt");
    }),
    step("type and restore: the text stays, Retry stays", async () => {
      s.composer.write(edited);
      await restore();
      await s.wait(() => recovery()?.restored, "the offer after Restore");
      assertEquals(s.client.revert.state.record, undefined);
      assertEquals(s.typed(), edited);
    }),
    step("Retry fails: still on offer", async () => {
      assertEquals(await retry(), "failed");
      assertEquals(recovery(), { boundaryID: "only", restored: true });
      assertEquals(talk.copies(), []);
      assertEquals(s.typed(), edited);
    }),
    step("type more, and Retry works: no draft is lost", async () => {
      s.composer.write(later);
      broken = false;
      assertEquals(await retry(), "saved");
      assertEquals(recovery(), undefined);
      const [copy, ...more] = talk.copies();
      assertEquals(more, []);
      assertEquals(copy.ids, whole);
      const drafts = Object.values(talk.drafts(copy));
      assertEquals(drafts.includes(before), true);
      assertEquals(drafts.includes(edited), true);
      assertEquals(s.typed(), later);
    }),
    step("revert again without a copy and dismiss it", async () => {
      broken = true;
      await revert();
      await s.phase("failed");
      s.client.revert.dismiss();
      assertEquals(s.client.revert.state.dismissed, true);
      assertEquals(recovery(), { boundaryID: "only", restored: false });
    }),
    step("keep without a copy: the revert stays, no new try", async () => {
      const tries = s.count("savedBranches.begin");
      history().keepWithoutCopy();
      assertEquals(recovery(), undefined);
      await drain();
      assertEquals(s.client.revert.state.record?.boundaryID, "only");
      assertEquals(s.count("savedBranches.begin"), tries);
      assertEquals(talk.copies().length, 1);
    }),
    step("restore, revert and delete the copy: not saved again", async () => {
      await restore();
      broken = false;
      await revert();
      await s.phase("saved");
      // Let the save finish: while it runs, no other could start anyway.
      await drain();
      const [copy] = talk.copies();
      const tries = s.count("savedBranches.begin");
      history().delete(copy.id);
      await s.wait(
        () => s.client.revert.state.copyRemoved,
        "the revert without its copy",
      );
      await drain();
      assertEquals(s.client.revert.state.phase, "staged");
      assertEquals(s.count("savedBranches.begin"), tries);
      assertEquals(talk.revert?.boundaryID, "only");
    }),
  ]);
});
