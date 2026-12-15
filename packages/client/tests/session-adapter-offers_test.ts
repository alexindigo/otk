// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import type { HarnessInstance } from "@otk/protocol";
import { sessionAdapterOffers } from "../task-navigation.ts";

Deno.test("new session offers only the connected adapters in the placed profile", function offersForPlace() {
  const base: HarnessInstance = {
    id: "profile",
    label: "Project",
    displayName: "First",
    kind: "first",
    version: "1",
    status: "connected",
    capabilities: [],
  };
  const extra: HarnessInstance = {
    ...base,
    id: "extra",
    profileID: base.id,
    displayName: "Second",
  };
  const offline: HarnessInstance = {
    ...extra,
    id: "offline",
    status: "reconnecting",
  };
  const foreign: HarnessInstance = {
    ...extra,
    id: "foreign",
    profileID: "elsewhere",
  };
  assertEquals(sessionAdapterOffers(base.id, [base, offline, foreign]), []);
  assertEquals(sessionAdapterOffers(base.id, [base, offline, extra, foreign]), [
    { instance: "profile", label: "New session (First)" },
    { instance: "extra", label: "New session (Second)" },
  ]);
  assertEquals(sessionAdapterOffers(undefined, [base, extra]), []);
});
