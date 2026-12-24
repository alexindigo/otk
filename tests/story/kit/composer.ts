// SPDX-License-Identifier: LGPL-3.0-only
/** What the user writes in one page's composer and what became of it, read
 * from the client owners the view reads. Pass the page as a function, because
 * a reload replaces it. */
import { assert } from "@std/assert";
import type { Selection, SessionActions } from "@otk/client";
import type { ClientPage } from "./client-page.ts";

export interface HeldPrompt {
  id: string;
  phase: string;
  text?: string;
}

export interface Composer {
  /** Replace the draft's text; returns the identity the draft will send as. */
  write(input: string): string;
  /** Press Send on the current draft. */
  send(): ReturnType<SessionActions["prompt"]>;
  /** Everything written for this session that the browser still holds. */
  held(): HeldPrompt[];
}

export function composer(page: () => ClientPage, target: Selection): Composer {
  const key = `${target.sidecarId}/${target.sessionID}`;
  return {
    write(input) {
      const { drafts } = page().client;
      drafts.writer(key)((draft) => ({ ...draft, input }));
      return drafts.prompts!.draft(key)!.messageID;
    },
    send() {
      const { actions, drafts, session } = page().client;
      assert(
        session.state.selection?.sidecarId === target.sidecarId &&
          session.state.selection.sessionID === target.sessionID,
        `the composer of ${key} is not on screen`,
      );
      const draft = drafts.current(key);
      return actions.prompt(
        [{ kind: "text", text: draft.input }],
        {},
        drafts.captureSend(key, draft),
      );
    },
    held: () =>
      (page().client.drafts.prompts?.snapshot() ?? []).flatMap((record) =>
        record.session === key
          ? [{
            id: record.messageID,
            phase: record.phase,
            text: "content" in record ? record.content.input : undefined,
          }]
          : []
      ),
  };
}
