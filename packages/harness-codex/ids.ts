// SPDX-License-Identifier: LGPL-3.0-only
import type { SessionID } from "@otk/contract";
import { AdapterFailure } from "./failure.ts";

export const sessionCode = "cdxv1";
const shape = /^cdxv1-([0-9A-Za-z][0-9A-Za-z_-]*)$/;

/** Codex thread IDs are UUIDs, so they stay readable inside the session ID. */
export const codexSessionID: {
  is(id: string): boolean;
  encode(thread: string): SessionID;
  decode(id: string): string;
} = {
  is(id: string): boolean {
    return shape.test(id);
  },
  encode(thread: string): SessionID {
    const id = `${sessionCode}-${thread}`;
    if (!shape.test(id)) {
      throw new AdapterFailure("params", "Expected a Codex thread ID");
    }
    return id as SessionID;
  },
  decode(id: string): string {
    const thread = shape.exec(id)?.[1];
    if (!thread) {
      throw new AdapterFailure("params", "Expected a Codex session ID");
    }
    return thread;
  },
};
