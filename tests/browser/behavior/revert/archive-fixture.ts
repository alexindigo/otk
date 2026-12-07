// SPDX-License-Identifier: LGPL-3.0-only
import type { Page } from "@playwright/test";
import { wire } from "../../fixtures/wire.ts";

/** Refuse one archive operation over the real connection. Neither native
 * mutation scheduling nor the request receipt store is faulted. */
export async function archiveFault(page: Page) {
  let method: string | undefined;
  let noScope = false;
  const trace = await wire(page, (frame) => {
    if (
      noScope && frame.t === "request" &&
      frame.method === "session.outbox.enqueue"
    ) {
      // Simulate an unavailable saved-copy profile at the server's new
      // forwarding boundary, independently of the old browser archive RPC.
      const { branchScope: _scope, ...params } = frame.params!;
      return { ...frame, params };
    }
    if (frame.t !== "request" || frame.method !== method) return frame;
    // OTK rejects unknown methods before admission; the client still receives
    // the ordinary terminal error for its original request reference.
    return { ...frame, method: "savedBranches.testUnavailable" };
  });
  return {
    trace,
    fail: (value: string | undefined = "savedBranches.begin") => {
      method = value;
    },
    omitSendScope() {
      noScope = true;
    },
    recover: () => {
      method = undefined;
    },
  };
}

export const heldSend = (page: Page) =>
  page.locator(".otk-toast").filter({
    has: page.getByRole("button", { name: "Send anyway", exact: true }),
  });
