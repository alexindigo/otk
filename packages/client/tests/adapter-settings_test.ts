// SPDX-License-Identifier: LGPL-3.0-only
import { assertEquals } from "@std/assert";
import {
  noAppliedAdapters,
  parseAdapterUnprovenFailure,
} from "../adapter-settings.ts";
import { RequestFailure } from "../failures.ts";
import { adapterInstanceStatuses } from "../harnesses.ts";
import type { HarnessInstance } from "@otk/protocol";

Deno.test("waiting for an adapter snapshot is not empty", function appliedAdapters() {
  const savedOn = {
    kind: "first",
    label: "First",
    description: "First adapter",
    enabled: true,
    applied: false,
    locked: false,
  };
  assertEquals(noAppliedAdapters(undefined), false);
  assertEquals(noAppliedAdapters([savedOn]), true);
  assertEquals(noAppliedAdapters([{ ...savedOn, applied: true }]), false);
});

Deno.test("the adapter confirmation preserves the server reason and unproven instances", function adapterConfirmation() {
  const reason = "Can't confirm Fixture agent is idle.";
  const unproven = [{ id: "fixture", label: "Fixture agent" }];
  const cause = new RequestFailure({
    code: "adapter.unproven",
    retry: "new-intent",
    diagnosticID: "unproven",
    facts: { reason, details: JSON.stringify({ unproven }) },
  });
  assertEquals(parseAdapterUnprovenFailure(cause), { reason, unproven });
});

Deno.test("the adapter confirmation tolerates absent or malformed details", function malformedAdapterConfirmation() {
  const reason = "Can't confirm Fixture agent is idle.";
  for (
    const details of [
      undefined,
      "not JSON",
      "null",
      "{}",
      '{"unproven":[null]}',
      '{"unproven":[{"id":"fixture","label":1}]}',
    ]
  ) {
    const cause = new RequestFailure({
      code: "adapter.unproven",
      retry: "new-intent",
      diagnosticID: "unproven",
      facts: { reason, details },
    });
    assertEquals(parseAdapterUnprovenFailure(cause), { reason, unproven: [] });
  }
  assertEquals(
    parseAdapterUnprovenFailure(
      new RequestFailure({
        code: "adapter.unproven",
        retry: "new-intent",
        diagnosticID: "unproven",
      }),
    ),
    { reason: "Can't confirm this adapter is idle.", unproven: [] },
  );
});

Deno.test("busy and unrelated failures do not open an adapter confirmation", function otherAdapterFailures() {
  assertEquals(
    parseAdapterUnprovenFailure(
      new RequestFailure({
        code: "adapter.busy",
        retry: "new-intent",
        diagnosticID: "busy",
        facts: { reason: "Fixture agent has active work." },
      }),
    ),
    undefined,
  );
  assertEquals(
    parseAdapterUnprovenFailure(new Error("adapter.unproven")),
    undefined,
  );
});

Deno.test("settings keep host and place availability separate from the saved setting", function adapterAvailability() {
  const host: HarnessInstance = {
    id: "host",
    kind: "native",
    adapterKind: "first",
    version: "1",
    label: "Local backend",
    status: "connected",
    capabilities: [],
  };
  const roster = {
    default: host.id,
    instances: [host, {
      ...host,
      id: "office",
      place: "office",
      label: "Office",
      status: "unavailable" as const,
      problem: { code: "dependency-missing", text: "Not installed" },
    }, { ...host, id: "other", adapterKind: "second" }],
  };
  assertEquals(adapterInstanceStatuses(roster, "first"), [
    { id: "host", text: "Host: connected", status: "running" },
    {
      id: "office",
      text: "Office: not available here (Not installed)",
      status: "unavailable",
    },
  ]);
  assertEquals(adapterInstanceStatuses(roster, "third"), []);
});
