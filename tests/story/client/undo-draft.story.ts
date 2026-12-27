// SPDX-License-Identifier: LGPL-3.0-only
/** The user reverts while a draft is typed, reloads the page, and restores the
 * conversation. The typed draft comes back exactly.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/identity-flow
 *   `revert.identity-confirmation-preservation-and-in-flow-geometry`: the
 *   review and Cancel send nothing and keep the draft; one confirmed revert is
 *   one request; the composer gets the reverted prompt; the record goes from
 *   saving to saved. Its geometry, captures and later sends stay there.
 * - revert/journeys `revert.restore-visible-with-full-draft-and-exact-transcript`:
 *   Restore returns the draft's text and the same messages. Attachments and
 *   native messages stay with the spec.
 */
import { assertEquals } from "@std/assert";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { outcome } from "../kit/waits.ts";

Deno.test("a typed draft survives a revert, a reload and Restore", async () => {
  const s = revertPage("undo");
  const { host, talk } = s;
  talk.exchange("first", "First prompt", "First reply");
  talk.exchange("second", "Second prompt", "Second reply");
  const whole = ["first", "first-reply", "second", "second-reply"];
  const kept = whole.slice(0, 2), reverted = whole.slice(2);
  const reply = host.hold("session.revert", {
    reply: (call) => talk.replies.revert(call),
  });
  const copy = host.hold("savedBranches.capture", {
    reply: (call) => talk.replies.capture(call),
  });
  const draft = "typed before the revert";
  let confirmed: Promise<void>;

  await story("revert with a typed draft", { host, cleanup: [s.close] }, [
    step("open the session and type", async () => {
      await s.start();
      assertEquals(s.shown(), whole);
      s.composer.write(draft);
    }),
    step("ask to revert, then cancel: nothing happens", async () => {
      await s.ask("second");
      assertEquals(
        s.client.revert.state.messages?.map(({ id }) => id),
        reverted,
      );
      s.client.revert.cancel();
      assertEquals(s.client.revert.state.phase, "idle");
      assertEquals(s.count("session.revert"), 0);
      assertEquals(s.typed(), draft);
    }),
    step("confirm: the page waits for the server's answer", async () => {
      await s.ask("second");
      confirmed = s.client.revert.confirm();
      await s.wait(() => reply.started, "the revert at OTK");
      assertEquals(s.client.revert.state.phase, "staging");
      assertEquals(s.shown(), whole);
      assertEquals(s.typed(), draft);
    }),
    step("the answer alone changes no message", async () => {
      reply.release();
      await s.wait(() => talk.revert, "the staged revert");
      await s.wait(
        () => s.client.revert.state.record?.boundaryID === "second",
        "the answer",
      );
      assertEquals(s.client.revert.state.phase, "staging");
      assertEquals(s.shown(), whole);
      assertEquals(s.typed(), draft);
    }),
    step("the publication shows the revert and refills", async () => {
      talk.publish();
      await outcome(confirmed, "the revert");
      assertEquals(s.shown(), kept);
      assertEquals(s.typed(), "Second prompt");
      await s.wait(() => copy.started, "the copy at OTK");
      assertEquals(s.client.revert.state.phase, "saving");
      copy.release();
      await s.phase("saved");
      assertEquals(s.count("session.revert"), 1);
      const [saved, ...more] = talk.copies();
      assertEquals(more, []);
      assertEquals(saved.ids, reverted);
      assertEquals(Object.values(talk.drafts(saved)).includes(draft), true);
    }),
    step("reload: the revert, its copy and the refill are back", async () => {
      await s.reload();
      await s.phase("saved");
      assertEquals(s.client.revert.state.record?.messageIDs, reverted);
      assertEquals(s.shown(), kept);
      assertEquals(s.typed(), "Second prompt");
      assertEquals(talk.copies().length, 1);
    }),
    step("restore: every message and the typed draft return", async () => {
      const restored = s.client.revert.restore();
      await s.wait(() => !talk.revert, "the cleared revert");
      talk.publish();
      await outcome(restored, "the restore");
      assertEquals(s.shown(), whole);
      assertEquals(s.typed(), draft);
      assertEquals(s.client.revert.state.record, undefined);
      assertEquals(s.count("session.restore"), 1);
      assertEquals(s.page.reports, []);
    }),
  ]);
});
