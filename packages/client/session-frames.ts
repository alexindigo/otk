// SPDX-License-Identifier: LGPL-3.0-only
/** Delivery of server frames to the selected session's owner. */
import type { FrameObserver } from "./server-resources.ts";
import type { ClientSession } from "./session.ts";

/** The session receives every frame its server's resources accepted, after
 * their reduction, and drops a removed server's transcripts and selection. */
export function sessionFrameObserver(
  session: Pick<ClientSession, "receive" | "removeServer">,
): FrameObserver {
  return {
    frame(id, frame, accepted) {
      if (accepted) session.receive(id, frame);
    },
    removed: (id) => session.removeServer(id),
  };
}
