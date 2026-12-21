// SPDX-License-Identifier: LGPL-3.0-only
import type { TestState } from "../fixtures/test-state.ts";

export async function createHeldCrumbTask(state: TestState, name: string) {
  await state.controller.call("scenario", {
    lease: state.lease.lease,
    action: "hold",
    sessionID: "tstv1-crumb-path",
  });
  return state.product("tasks.create", {
    directory: state.directory,
    name,
    // The held chain inherits task membership from its root.
    sessions: ["tstv1-visual-1"],
  });
}
