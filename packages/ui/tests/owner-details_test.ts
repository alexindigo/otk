// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals, assertStringIncludes } from "@std/assert";
import { createOwnerDetails, projectOwnerDetails } from "@otk/client";
import {
  ownerDetailsRefreshAction,
  ownerIndicatorView,
} from "../components/owner-indicator.ts";
import { factHelp } from "../components/tooltip.ts";

Deno.test("owner indicator help and popover header preserve source, count, status and drain access", () => {
  const owner = {
    kind: "container-custom" as const,
    instance: "container",
    name: "Work",
    status: "running" as const,
    count: 2,
    source: "From program Work",
  };
  const view = ownerIndicatorView(owner, true);
  assertEquals(view.led, "connected");
  assertEquals(view.help.source, owner.source);
  assertStringIncludes(
    factHelp(view.help)["data-otk-help-details"],
    "Click for providers & usage",
  );
  assertStringIncludes(view.help.details, "2 sessions");
  const blocked = ownerIndicatorView({
    ...owner,
    drain: {
      id: "drain",
      role: "source",
      peerInstance: "other",
      state: "active",
      moved: 0,
      busy: 0,
      blocked: 1,
      remaining: 1,
      missingModels: ["provider/model"],
    },
  }, true);
  assertEquals(blocked.blocked, true);
  assertEquals(blocked.effective, "drain-blocked");
  assertStringIncludes(blocked.help.details, "Missing: provider/model");
  assertStringIncludes(blocked.help.details, "Click for details");
  const content = projectOwnerDetails({
    owner,
    integrations: [],
    tools: [],
    loadingProviders: true,
    loadingQuota: true,
  });
  assertEquals(content.loadingProviders, true);
  assertEquals(content.loadingQuota, true);
  assertEquals(content.sessions, "2 sessions");
});

Deno.test("owner popover Refresh action waits for its demand-owned read", async () => {
  let reads = 0;
  const details = createOwnerDetails({
    acquire: () => undefined,
    usage: () => {
      reads++;
      return Promise.resolve({ observedAt: 1, entries: [] });
    },
  });
  details.update({
    kind: "container-default",
    name: "Work",
    instance: "container",
  });
  details.open();
  const action = ownerDetailsRefreshAction(details);
  assertEquals(action.availability(), { available: true });
  assertEquals(await action.run(), { kind: "shown" });
  assertEquals(reads, 1);
  details.close();
  await action.run();
  assertEquals(reads, 1);
  details.dispose();
});
