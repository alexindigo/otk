// SPDX-License-Identifier: LGPL-3.0-only
/** The user edits the composer after a revert and then restores the
 * conversation. Two drafts now matter: the one typed before the revert and the
 * edited one. Neither is lost, across a reload too.
 *
 * Browser assertions this covers (P8 may trim them from the browser specs):
 * - revert/saved-branches `revert.restore-retains-both-edited-drafts-across-reload`:
 *   Restore keeps the edited draft and offers the earlier one; after a reload
 *   the saved copy holds both, and taking the earlier one asks first.
 */
import { assertEquals } from "@std/assert";
import { revertPage } from "../kit/revert-page.ts";
import { step, story } from "../kit/story.ts";
import { outcome } from "../kit/waits.ts";

Deno.test("Restore keeps the edited draft and the earlier one", async () => {
  const s = revertPage("drafts");
  const { host, talk } = s;
  talk.exchange("only", "Only prompt", "Only reply");
  const before = "typed before the revert";
  const edited = "typed after the revert";
  const history = () => s.client.branchHistory;
  const copyDrafts = () => Object.values(talk.drafts(talk.copies()[0]));

  await story("two drafts around a revert", { host, cleanup: [s.close] }, [
    step("revert with a draft, then type another", async () => {
      await s.start();
      s.composer.write(before);
      await s.ask("only");
      const confirmed = s.client.revert.confirm();
      await s.wait(() => talk.revert, "the staged revert");
      talk.publish();
      await outcome(confirmed, "the revert");
      await s.phase("saved");
      s.composer.write(edited);
    }),
    step("restore keeps the edited draft and offers the other", async () => {
      const restored = s.client.revert.restore();
      await s.wait(() => !talk.revert, "the cleared revert");
      talk.publish();
      await outcome(restored, "the restore");
      assertEquals(s.shown(), ["only", "only-reply"]);
      assertEquals(s.typed(), edited);
      await s.wait(() => history().state.choice, "the offer");
      assertEquals(history().state.choice?.draft.input, before);
    }),
    step("keep the edited draft and reload", async () => {
      await outcome(
        Promise.resolve(history().choose(false)),
        "keeping the draft",
      );
      assertEquals(history().state.choice, undefined);
      assertEquals(s.typed(), edited);
      await s.reload();
      assertEquals(s.typed(), edited);
      assertEquals(talk.copies().length, 1);
      assertEquals(copyDrafts().includes(before), true);
      assertEquals(copyDrafts().includes(edited), true);
    }),
    step("open the copy and take the earlier draft: it asks", async () => {
      const [copy] = await s.wait(() => {
        const copies = history().finished(s.target);
        return copies.length ? copies : undefined;
      }, "the saved copy");
      history().open(copy.id);
      await s.wait(() => history().state.opened === copy.id, "the open copy");
      const draft = history().state.branches[0].drafts
        .find(({ value }) => value.input === before)!;
      await outcome(
        Promise.resolve(history().reuse(copy.id, draft.value, draft.label)),
        "the choice",
      );
      assertEquals(history().state.choice?.draft.input, before);
      assertEquals(s.typed(), edited);
    }),
    step("use it: the edited draft stays in the copy", async () => {
      await outcome(
        Promise.resolve(history().choose(true)),
        "using the earlier draft",
      );
      assertEquals(s.typed(), before);
      assertEquals(copyDrafts().includes(edited), true);
      await s.reload();
      assertEquals(s.typed(), before);
      assertEquals(copyDrafts().includes(edited), true);
      assertEquals(s.page.reports, []);
    }),
  ]);
});
