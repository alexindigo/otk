// SPDX-License-Identifier: LGPL-3.0-only
/** The user restores a reverted conversation and leaves before it finishes:
 * once while the server is still clearing the revert, once after it answered
 * but before the page read the conversation again.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/journeys
 *   `revert.restore-settles-origin-draft-after-leaving-during-native-clear`
 *   and `revert.restore-settles-origin-draft-after-cancelled-reconciliation`:
 *   the restored session gets its own draft back, the other session's draft is
 *   untouched, and the conversation is whole on return.
 * - revert/journeys `revert.undo-restore-after-navigation-and-command-surfaces`:
 *   Restore after leaving and returning brings the draft and messages back.
 *   The command surfaces stay with the spec.
 */
import { assertEquals } from "@std/assert";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { drain, outcome } from "../kit/waits.ts";

Deno.test("Restore settles the right draft after the user left", async () => {
  const s = revertPage("away");
  const { host, talk } = s;
  talk.exchange("only", "Only prompt", "Only reply");
  const whole = ["only", "only-reply"];
  const clearing = host.hold("session.restore", {
    times: 1,
    reply: (call) => talk.replies.restore(call),
  });
  const draft = "mine, before the revert";
  const elsewhere = "typed in the other session";
  let restored: Promise<void>;
  const undo = async () => {
    await outcome(s.client.revert.undo(), "the review");
    const undone = s.client.revert.confirm();
    await s.wait(() => talk.revert, "the staged revert");
    talk.publish();
    await outcome(undone, "the undo");
    assertEquals(s.typed(), "Only prompt");
    await s.phase("saved");
  };

  await story("leave during Restore", { host, cleanup: [s.close] }, [
    step("undo with a typed draft", async () => {
      await s.start();
      s.composer.write(draft);
      await undo();
    }),
    step("restore, and leave while the server still clears", async () => {
      restored = s.client.revert.restore();
      await s.wait(() => clearing.started, "the restore at OTK");
      assertEquals(s.client.revert.state.phase, "restoring");
      await s.view(s.other);
      assertEquals(s.client.revert.state.record, undefined);
      s.otherComposer.write(elsewhere);
      assertEquals(s.typed(), "Only prompt");
    }),
    step("the server clears it: only the first draft changes", async () => {
      clearing.release();
      await outcome(restored, "the restore");
      talk.publish();
      assertEquals(s.typed(), draft);
      assertEquals(s.typed(s.other), elsewhere);
    }),
    step("return: the conversation is whole", async () => {
      await s.view(s.target);
      await s.wait(() => s.shown().length === 2, "the restored messages");
      assertEquals(s.shown(), whole);
      assertEquals(s.client.revert.state.record, undefined);
      assertEquals(s.typed(), draft);
    }),
    step("undo again, leave and return, then restore", async () => {
      await undo();
      await s.view(s.other);
      await s.view(s.target);
      await s.phase("saved");
      assertEquals(s.typed(), "Only prompt");
      restored = s.client.revert.restore();
      await s.wait(() => !talk.revert, "the cleared revert");
      await s.wait(
        () => host.callsTo("session.restore").at(-1)?.deliveries === 1,
        "the answer",
      );
      await drain();
      assertEquals(s.client.revert.state.phase, "restoring");
    }),
    step("leave before the page reads the conversation again", async () => {
      await s.view(s.other);
      await outcome(restored, "the restore");
      assertEquals(s.typed(), draft);
      assertEquals(s.typed(s.other), elsewhere);
      talk.publish();
      await s.view(s.target);
      await s.wait(() => s.shown().length === 2, "the restored messages");
      assertEquals(s.client.revert.state.record, undefined);
      assertEquals(s.typed(), draft);
      assertEquals(s.count("session.restore"), 2);
      assertEquals(s.page.reports, []);
    }),
  ]);
});
